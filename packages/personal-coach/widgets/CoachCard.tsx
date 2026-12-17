import { useState } from "react";
import type { CoachHomeDto, CoachWeekDayDto } from "./api.ts";
import { coachLine, moodOfToday, type DayFeed } from "./dayFeed.ts";
import { t } from "./strings.ts";
import type { CoachClient } from "./client.ts";

const DAY_NAMES = [
  "coach.proposal.day.sun", "coach.proposal.day.mon", "coach.proposal.day.tue", "coach.proposal.day.wed",
  "coach.proposal.day.thu", "coach.proposal.day.fri", "coach.proposal.day.sat",
] as const;
const MOODS = [1, 2, 3, 4] as const;

/** Seven local days, oldest first. Shapes are fills and dashed outlines, never `border`, never red. */
export function WeekStrip({ week }: { week: readonly CoachWeekDayDto[] }) {
  return <ol className="coach-week" aria-label={t("coach.card.week")}>
    {week.map((day, index) => {
      const name = t(DAY_NAMES[day.weekday]!);
      const last = index === week.length - 1;
      const status = last && day.status === "open" ? "open" : day.status;
      return <li
        key={day.dateKey} className="coach-week-day"
        {...(last ? { "aria-current": "date" as const } : {})}
      >
        <span
          className="coach-week-cell" data-status={status} role="img"
          aria-label={t("coach.card.weekDay", { day: name, status: t(`coach.card.week.${status}`) })}
        />
        <span className="coach-week-name" aria-hidden="true">{name}</span>
      </li>;
    })}
  </ol>;
}

/**
 * The coach at the top of Today: one line about the day, the last seven days,
 * and a one-tap mood. A low mood turns the line into the easy version.
 */
export function CoachCard({ home, feed, client, timeZone, onEasy, onPlan }: {
  home: CoachHomeDto;
  feed: DayFeed;
  client: CoachClient;
  timeZone: string;
  /** Do the focal item's easy version. */
  onEasy(): void;
  /** The day is empty: talk it through. */
  onPlan?: () => void;
}) {
  const [picked, setPicked] = useState<1 | 2 | 3 | 4 | null>(null);
  const mood = picked ?? moodOfToday(home, timeZone);
  const line = coachLine(feed, home, mood);
  return <section className="coach-card">
    <p className="coach-card-line" role="status">
      {line.text}
      {line.easy && <>{" "}<button type="button" className="coach-day-inlinebtn" onClick={onEasy}>{t("coach.card.easyAction")}</button></>}
      {feed.emptyDay && onPlan && <>{" "}<button type="button" className="coach-day-inlinebtn" onClick={onPlan}>{t("coach.card.planTogether")}</button></>}
    </p>
    {home.week && home.week.length > 0 && <WeekStrip week={home.week} />}
    <div className="coach-mood" role="radiogroup" aria-label={t("coach.card.mood")}>
      {MOODS.map((value) => (
        <button
          key={value} type="button" role="radio" className="coach-mood-chip" aria-checked={mood === value}
          onClick={() => { setPicked(value); void client.mood(value); }}
        >{t(`coach.card.mood.${value}`)}</button>
      ))}
    </div>
  </section>;
}
