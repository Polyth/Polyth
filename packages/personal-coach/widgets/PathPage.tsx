// Шлях: where the goal leads, what comes next, the practices, the marks on the way, all goals.
import { useMemo, useState, type ReactNode } from "react";
import { StandingAct, StandingMishap, StandingWait } from "@polyth/standing-chat/widgets";
import type { CoachProposalDto } from "./api.ts";
import { coachLocalDateKey } from "./coachTime.ts";
import type { CoachPageProps } from "./pages.ts";
import { GoalPart } from "./path/GoalPart.tsx";
import { GoalsPart, MilesPart } from "./path/GoalsPart.tsx";
import { NextPart } from "./path/NextPart.tsx";
import { OfferPart } from "./path/OfferPart.tsx";
import { PracticesPart } from "./path/PracticesPart.tsx";
import { usePath } from "./path/usePath.ts";
import { heldItems, nextLines } from "./pathModel.ts";
import { useCoach } from "./store.ts";
import { t } from "./strings.ts";

export function PathPage(props: CoachPageProps): ReactNode {
  const path = usePath(props);
  const { home } = useCoach(props.client);
  const { data, goal } = path;
  const timeZone = home?.profile.timeZone || "UTC";
  const today = home?.date ?? coachLocalDateKey(Date.now(), timeZone);
  const [answered, setAnswered] = useState<ReadonlyArray<{ proposal: CoachProposalDto; how: "accepted" | "rejected" }>>([]);
  const held = useMemo(() => heldItems(home), [home]);
  const lines = useMemo(() => (data ? nextLines({ tasks: data.tasks, routines: data.routines, home, held, today, timeZone }) : []), [data, home, held, today, timeZone]);

  if (!data) {
    return path.failed
      ? <StandingMishap actions={<StandingAct onClick={() => void path.reload()}>{t("coach.path.retry")}</StandingAct>}>{t("coach.path.loadFailed2")}</StandingMishap>
      : <div aria-busy="true"><StandingWait lines={6} /></div>;
  }
  const waiting = data.proposals.filter(({ id, status }) => status === "pending" && !answered.some(({ proposal }) => proposal.id === id));
  const offers = [...answered.map(({ proposal, how }) => ({ proposal, how })), ...waiting.map((proposal) => ({ proposal, how: undefined }))];
  return (
    <>
      {goal && <GoalPart key={goal.id} path={path} goal={goal} held={held} today={today} timeZone={timeZone} props={props} />}
      {!goal && <GoalsPart path={path} props={props} />}
      {offers.map(({ proposal, how }) => (
        <OfferPart
          key={proposal.id} proposal={proposal} {...(how ? { answered: how } : {})} path={path} timeZone={timeZone} props={props}
          onAnswered={(item, result) => setAnswered((now) => [...now, { proposal: item, how: result }])}
        />
      ))}
      {(goal || !!lines.length) && <NextPart path={path} lines={lines} goal={goal} today={today} timeZone={timeZone} props={props} />}
      {(goal || !!data.routines.length) && <PracticesPart today={today} routines={data.routines} held={held} props={props} />}
      {goal?.measure && path.way && <MilesPart way={path.way} props={props} />}
      {goal && <GoalsPart path={path} props={props} />}
    </>
  );
}
