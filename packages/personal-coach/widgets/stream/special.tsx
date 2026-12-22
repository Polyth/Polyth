// The entries that stand out, by air and one larger line and nothing else: a
// word of encouragement, a week, a result that is worth a drawing.
import { shiftDay } from "@polyth/standing-chat";
import { StandingAct, StandingLink, StandingReplies, StandingSaid, useStanding, type StandingEntryProps } from "@polyth/standing-chat/widgets";
import { useState, useSyncExternalStore } from "react";
import { MeasureChart } from "../MeasureChart.tsx";
import { coachLocalDateKey } from "../coachTime.ts";
import { currentLocale, t } from "../strings.ts";
import { useWork } from "./act.ts";
import { useCoachStream } from "./context.ts";
import { measureOf, Written } from "./records.tsx";
import { Answer, NotDone, Reply } from "./said.tsx";
import { capital, chartTitle, cheerParts } from "./wording.ts";

const back = (label: string) => ({ label, go() {} });

export function Cheer({ entry }: StandingEntryProps) {
  const { labels, jump } = useStanding();
  const { day: { timeZone } } = useCoachStream();
  const { phrase, about } = entry.data as unknown as { phrase: string; about?: string };
  const { was, is } = cheerParts(phrase);
  return (
    <div className="coach-cheer">
      <p className="standing-big">{was && <span>{was} </span>}<b>{is}</b></p>
      {about && about !== coachLocalDateKey(entry.at, timeZone) && <StandingLink onClick={() => void jump({ day: about }, back(t("coach.stream.back.words")))}>{capital(labels.date(about))}</StandingLink>}
    </div>
  );
}

export function Measure(props: StandingEntryProps) {
  const { jump } = useStanding();
  const { label, unit, series, target } = measureOf(props.entry);
  // A line needs two days: a day's results are one point of it.
  if (!series || new Set(series.map(([day]) => day)).size < 2) return <Written {...props} />;
  const title = chartTitle(label, series, unit);
  return (
    <section className="coach-result" aria-label={title}>
      <h3 className="coach-result-title">{title}</h3>
      <MeasureChart
        points={series.map(([day, value]) => ({ day, value }))} summary={title} {...(unit ? { unit } : {})} {...(target === undefined ? {} : { target })}
        onDay={(day) => void jump({ day }, back(t("coach.stream.back.chart")))}
      />
    </section>
  );
}

interface WeekData {
  weekId: string; from: string; to: string; headline: string; next?: string;
  days: Array<{ day: string; state: string }>; acceptedAt?: number;
}
const PRACTISED = new Set(["done", "partial", "easy"]);

export function Week({ entry, past, settled }: StandingEntryProps) {
  const { labels, jump, stream } = useStanding();
  const { api, written, follow } = useCoachStream();
  const data = entry.data as unknown as WeekData;
  const { days } = useSyncExternalStore(stream.subscribe, stream.getState);
  const held = new Set(days.map(({ day }) => day));
  const work = useWork();
  const [answered, setAnswered] = useState<"accept" | "discuss" | null>(null);
  const said = data.acceptedAt || answered === "accept" ? "coach.stream.week.fits" : answered === "discuss" ? "coach.stream.discuss" : null;
  const week = Array.from({ length: 7 }, (_, index) => shiftDay(data.from, index));
  const short = new Intl.DateTimeFormat(currentLocale(), { weekday: "short", timeZone: "UTC" });
  const press = (id: string): void => work.run(async () => {
    if (id === "accept") await api.acceptWeek!(data.weekId);
    else follow((await api.discussWeek!(data.weekId)).sessionId);
    setAnswered(id as "accept" | "discuss");
    await written(entry.at);
  });
  return (
    <article className="coach-review" aria-label={t("coach.stream.week.name")}>
      <div>
        <p className="standing-kicker">{t("coach.stream.week.caption", { dates: labels.within({ unit: "week", start: data.from, end: data.to }) })}</p>
        <h3 className="standing-big">{data.headline}</h3>
      </div>
      <ul className="coach-days">
        {week.map((day) => {
          const done = PRACTISED.has(data.days.find((one) => one.day === day)?.state ?? "");
          return (
            <li key={day} data-done={done || undefined}>
              <button
                type="button" disabled={!held.has(day)} onClick={() => void jump({ day }, back(t("coach.stream.back.week")))}
                aria-label={t(done ? "coach.stream.week.dayWith" : "coach.stream.week.dayWithout", { date: labels.date(day) })}
              ><i aria-hidden="true" />{short.format(Date.parse(`${day}T00:00:00Z`))}</button>
            </li>
          );
        })}
      </ul>
      {data.next && <p className="standing-note">{data.next}</p>}
      {!past && !settled && !said && (data.next ? (
        <>
          <StandingSaid entry={{ id: `${entry.id}:ask`, kind: "them", at: entry.at, text: t("coach.stream.week.ask") }} />
          <StandingReplies
            disabled={work.busy} onAnswer={({ id }) => press(id)}
            answers={[{ id: "accept", label: t("coach.stream.week.fits") }, { id: "discuss", label: t("coach.stream.discuss") }]}
          />
        </>
      ) : <div className="standing-acts"><StandingAct disabled={work.busy} onClick={() => press("discuss")}>{t("coach.stream.discuss")}</StandingAct></div>)}
      {!past && said && <Answer entry={entry} text={t(said)} />}
      {!past && said === "coach.stream.week.fits" && <Reply entry={entry} text={t("coach.stream.week.agreed")} />}
      {work.failed && <NotDone />}
    </article>
  );
}
