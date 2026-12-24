// Шлях: where the goal leads, one week of everything done for it, the other goals.
import { useMemo, useState, type ReactNode } from "react";
import { StandingAct, StandingMishap, StandingWait } from "@polyth/standing-chat/widgets";
import type { CoachProposalDto } from "./api.ts";
import { coachLocalDateKey } from "./coachTime.ts";
import type { CoachPageProps } from "./pages.ts";
import { GoalPart } from "./path/GoalPart.tsx";
import { GoalsPart } from "./path/GoalsPart.tsx";
import { OfferPart } from "./path/OfferPart.tsx";
import { usePath } from "./path/usePath.ts";
import { WeekPart } from "./path/WeekPart.tsx";
import { heldItems } from "./pathModel.ts";
import { useCoach } from "./store.ts";
import { t } from "./strings.ts";
import { weekPlan } from "./weekModel.ts";

export function PathPage(props: CoachPageProps): ReactNode {
  const path = usePath(props);
  const { home } = useCoach(props.client);
  const { data, goal } = path;
  const timeZone = home?.profile.timeZone || "UTC";
  const today = home?.date ?? coachLocalDateKey(Date.now(), timeZone);
  const [answered, setAnswered] = useState<ReadonlyArray<{ proposal: CoachProposalDto; how: "accepted" | "rejected" }>>([]);
  const held = useMemo(() => heldItems(home), [home]);
  const source = useMemo(() => data && { ...data, held, today, timeZone }, [data, held, today, timeZone]);
  const plan = useMemo(() => source && weekPlan(source, goal), [source, goal]);

  if (!data || !source || !plan) {
    return path.failed
      ? <StandingMishap actions={<StandingAct onClick={() => void path.reload()}>{t("coach.path.retry")}</StandingAct>}>{t("coach.path.loadFailed2")}</StandingMishap>
      : <div aria-busy="true"><StandingWait lines={6} /></div>;
  }
  const waiting = data.proposals.filter(({ id, status }) => status === "pending" && !answered.some(({ proposal }) => proposal.id === id));
  const offers = [...answered.map(({ proposal, how }) => ({ proposal, how })), ...waiting.map((proposal) => ({ proposal, how: undefined }))];
  const goals = <GoalsPart path={path} source={source} props={props} />;
  return (
    <>
      {goal ? <GoalPart key={`goal:${goal.id}`} path={path} goal={goal} held={held} today={today} timeZone={timeZone} props={props} /> : goals}
      {offers.map(({ proposal, how }) => (
        <OfferPart
          key={proposal.id} proposal={proposal} {...(how ? { answered: how } : {})} path={path} timeZone={timeZone} props={props}
          onAnswered={(item, result) => setAnswered((now) => [...now, { proposal: item, how: result }])}
        />
      ))}
      {(goal || !!plan.rows.length) && <WeekPart key={`week:${goal?.id ?? ""}`} path={path} plan={plan} goal={goal} today={today} timeZone={timeZone} props={props} />}
      {goal && goals}
    </>
  );
}
