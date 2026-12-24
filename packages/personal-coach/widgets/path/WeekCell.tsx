// A row of the page: its name, what about it, and its days under the letters of the week.
import type { ReactNode } from "react";
import { WEEK_ORDER, weekdayName } from "../pathModel.ts";
import { t } from "../strings.ts";
import type { DayMark } from "../weekModel.ts";

/** Seven marks for the eye, the same in words for who listens. */
function Days({ marks, now }: { marks: readonly DayMark[]; now: number }): ReactNode {
  const said = (["done", "ahead", "open"] as const).flatMap((kind) => {
    const days = WEEK_ORDER.filter((_, index) => marks[index] === kind).map((day) => weekdayName(day));
    return days.length ? [t(`coach.path.week.${kind}`, { days: days.join(", ") })] : [];
  });
  return (
    <span className="coach-week-days" role="img" aria-label={said.join(". ") || t("coach.path.week.free")}>
      {marks.map((mark, index) => <i key={index} data-mark={mark} data-now={index === now || undefined} />)}
    </span>
  );
}

export const WeekCell = ({ title, about, marks, now = -1 }: { title: string; about: ReactNode; marks?: readonly DayMark[]; now?: number }): ReactNode => (
  <span className="coach-week-cell">
    <b>{title}</b>
    <span>{about}</span>
    {marks && <Days marks={marks} now={now} />}
  </span>
);
