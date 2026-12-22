// The first plan as one entry: the goal, what is done and when, and one button.
import { StandingAct, StandingLine, StandingLines, StandingOffer, useStanding, type StandingEntryProps } from "@polyth/standing-chat/widgets";
import { coachLocalDateKey } from "../coachTime.ts";
import { rhythmText } from "../path/PracticesPart.tsx";
import { useWork } from "../stream/act.ts";
import { useCoachStream } from "../stream/context.ts";
import { NotDone } from "../stream/said.tsx";
import { withMinutes } from "../stream/wording.ts";
import { t } from "../strings.ts";
import type { CoachPlanData } from "../talkApi.ts";

export function PlanEntry({ entry }: StandingEntryProps) {
  const { compose, labels } = useStanding();
  const { api, ui, day, toLine, openGoal } = useCoachStream();
  const { Button } = ui;
  const data = entry.data as unknown as CoachPlanData;
  const work = useWork();
  const { goal, state, startedAt } = data;
  const dayOf = (at: number): string => coachLocalDateKey(at, day.timeZone);
  const title = !goal ? t("coach.beginning.untitled")
    : goal.targetAt ? t("coach.beginning.goalBy", { goal: goal.title, date: labels.date(dayOf(goal.targetAt)) }) : goal.title;
  const started = state === "started";
  const start = (): void => work.run(async () => {
    const line = await api.talk.start(data.proposalIds);
    toLine(Promise.resolve(line));
  });
  return (
    <StandingOffer
      label={t("coach.beginning.kicker")} kicker={t("coach.beginning.kicker")} title={title}
      {...(started ? {
        outcome: startedAt === undefined || dayOf(startedAt) === day.today
          ? t("coach.beginning.startedToday") : t("coach.beginning.startedOn", { date: labels.date(dayOf(startedAt)) }),
      } : {})}
      actions={started ? <StandingAct onClick={openGoal}>{t("coach.beginning.openPath")}</StandingAct> : (
        <>
          <Button variant="primary" disabled={data.making || work.busy} onClick={start}>{t("coach.beginning.start")}</Button>
          <Button variant="ghost" disabled={work.busy} onClick={() => compose({ hint: t("coach.beginning.changeHint") })}>{t("coach.beginning.change")}</Button>
        </>
      )}
    >
      <StandingLines>
        {data.practices.map(({ title: name, cadence, minutesOfDay, minutes }) => (
          <StandingLine key={name} name={rhythmText({ cadence, ...(minutesOfDay === undefined ? {} : { preferredMinuteOfDay: minutesOfDay }) })}>
            {withMinutes(name, minutes)}
          </StandingLine>
        ))}
        {(data.also ?? []).map((name) => <StandingLine key={name} name={t("coach.beginning.once")}>{name}</StandingLine>)}
      </StandingLines>
      {work.failed && <NotDone />}
    </StandingOffer>
  );
}
