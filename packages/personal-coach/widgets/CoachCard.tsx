import type { CoachHomeDto, CoachWeekAheadDayDto, CoachWeekDayDto } from "./api.ts";
import { coachLine, moodOfToday, type DayFeed } from "./dayFeed.ts";
import { t } from "./strings.ts";

const DAY_NAMES = [
  "coach.proposal.day.sun", "coach.proposal.day.mon", "coach.proposal.day.tue", "coach.proposal.day.wed",
  "coach.proposal.day.thu", "coach.proposal.day.fri", "coach.proposal.day.sat",
] as const;

/**
 * Seven local days. Shapes are fills and dashed outlines, never `border`, never red.
 * The rolling strip (`home.week`) ends on today; the Monday–Sunday strip (`home.weekAhead`)
 * marks today inside it, and its later days are hairline rings.
 */
export function WeekStrip({ week, today }: { week: ReadonlyArray<CoachWeekDayDto | CoachWeekAheadDayDto>; today?: string }) {
  return <ol className="coach-week" aria-label={t("coach.card.week")}>
    {week.map((day, index) => {
      const name = t(DAY_NAMES[day.weekday]!);
      const last = today !== undefined ? day.dateKey === today : index === week.length - 1;
      // A day that has not come is a hairline ring; today stays "open" until it is done.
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

/** The coach's mark: a ring with a core. The core breathes (day.css switches it off under reduced motion or low resource). */
export function CoachMark({ size = 18 }: { size?: number }) {
  return <svg className="coach-mark" width={size} height={size} viewBox="0 0 18 18" aria-hidden="true" focusable="false">
    <circle className="coach-mark-ring" cx="9" cy="9" r="7.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <circle className="coach-mark-core" cx="9" cy="9" r="3.4" fill="currentColor" />
  </svg>;
}

const RING_R = 44;
const RING_C = 2 * Math.PI * RING_R;

/** The day ring: arc = done / due, with the numbers inside. An empty day is an empty ring. */
export function DayRing({ done, due, celebrating = false }: { done: number; due: number; celebrating?: boolean }) {
  const share = due > 0 ? Math.min(1, done / due) : 0;
  return <div className="coach-ring" role="img" aria-label={t("coach.hero.ringAria", { done, due })} {...(celebrating ? { "data-celebrate": "" } : {})}>
    <svg viewBox="0 0 104 104" aria-hidden="true" focusable="false">
      <circle className="coach-ring-track" cx="52" cy="52" r={RING_R} fill="none" strokeWidth="10" />
      {share > 0 && <circle
        className="coach-ring-fill" cx="52" cy="52" r={RING_R} fill="none" strokeWidth="10" strokeLinecap="round"
        strokeDasharray={`${(RING_C * share).toFixed(2)} ${RING_C.toFixed(2)}`}
      />}
    </svg>
    <span className="coach-ring-label">
      <b>{done}<span className="coach-ring-of"> / {due}</span></b>
      <span>{t("coach.hero.today")}</span>
    </span>
  </div>;
}

/**
 * The hero of Today: the day ring and, beside it, the coach's mark and one
 * line in its own words (`home.phrase`). With no phrase the line is the
 * existing one about the day; a low mood turns it into the easy version.
 */
export function CoachHero({ home, feed, timeZone, onEasy, onPlan, celebrating = false }: {
  home: CoachHomeDto;
  feed: DayFeed;
  timeZone: string;
  /** Do the focal item's easy version. */
  onEasy(): void;
  /** The day is empty: talk it through. */
  onPlan?: () => void;
  /** The ring just closed: it plays its short completion. */
  celebrating?: boolean;
}) {
  const ring = home.ring ?? { done: feed.count.done, due: feed.count.total };
  const phrase = home.phrase?.text;
  const line = coachLine(feed, home, moodOfToday(home, timeZone));
  return <section className="coach-hero" aria-label={t("coach.workspace.title")}>
    <DayRing done={ring.done} due={ring.due} celebrating={celebrating} />
    <div className="coach-hero-voice">
      <span className="coach-hero-who"><CoachMark />{t("coach.workspace.title")}</span>
      <p className="coach-hero-phrase" role="status">
        {phrase ?? line.text}
        {!phrase && line.easy && <>{" "}<button type="button" className="coach-day-inlinebtn" onClick={onEasy}>{t("coach.card.easyAction")}</button></>}
        {!phrase && feed.emptyDay && onPlan && <>{" "}<button type="button" className="coach-day-inlinebtn" onClick={onPlan}>{t("coach.card.planTogether")}</button></>}
      </p>
    </div>
  </section>;
}
