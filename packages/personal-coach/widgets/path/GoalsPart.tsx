import { useState, type ReactNode } from "react";
import { StandingAct, StandingEdit, StandingFold, StandingFolds, StandingGo, StandingTopic } from "@polyth/standing-chat/widgets";
import type { CoachGoalDto } from "../api.ts";
import { formatNumber } from "../runModel.ts";
import { measured } from "../measureModel.ts";
import type { CoachPageProps } from "../pages.ts";
import { PlusIcon } from "../pieceIcons.ts";
import { currentLocale, t } from "../strings.ts";
import { weekPlan, type WeekSource } from "../weekModel.ts";
import type { PathState } from "./usePath.ts";
import { WeekCell } from "./WeekCell.tsx";

const ORDER = { active: 0, paused: 1, completed: 2, cancelled: 3 } as const;

/** The other goals, each with how it goes; a tap brings one to the top. */
export function GoalsPart({ path, source, props }: { path: PathState; source: WeekSource; props: CoachPageProps }): ReactNode {
  const [adding, setAdding] = useState(false);
  const goals = source.goals.filter(({ id }) => id !== path.goal?.id).sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.priority - a.priority);
  const kept = goals.filter(({ status }) => status !== "cancelled");
  const archived = goals.filter(({ status }) => status === "cancelled");

  const show = (id: string): void => {
    path.pick(id);
    // To the top, where it now stands.
    requestAnimationFrame(() => { const title = document.getElementById("coach-path-goal"); title?.focus({ preventScroll: true }); title?.scrollIntoView({ block: "center" }); });
  };
  const state = (goal: CoachGoalDto): string => {
    const { status, measure } = goal;
    if (status !== "active") return t(status === "paused" ? "coach.path.paused" : status === "completed" ? "coach.path.reachedGoal" : "coach.path.archived");
    if (measure?.current !== undefined) return t("coach.path.goals.number", { now: formatNumber(measure.current, currentLocale()), target: measured(measure.target, measure.unit) });
    const { done, all } = weekPlan(source, goal);
    return all ? t("coach.path.goals.week", { done, all }) : t("coach.path.now");
  };
  const row = (goal: CoachGoalDto): ReactNode => (
    <li key={goal.id}><StandingGo onClick={() => show(goal.id)}><WeekCell title={goal.title} about={state(goal)} /></StandingGo></li>
  );
  const archive = !!archived.length && <li key="archive"><StandingFold title={t("coach.path.goals.archive")} quiet><StandingFolds>{archived.map(row)}</StandingFolds></StandingFold></li>;
  const add = adding ? (
    <StandingEdit
      label={t("coach.path.goals.newLabel")} placeholder={t("coach.path.goals.newLabel")} value="" maxLength={240} onCancel={() => setAdding(false)}
      onSave={async (title) => {
        let made: CoachGoalDto | null = null;
        await path.run(async () => { made = await props.api.createGoal({ title }); });
        setAdding(false);
        if (made) show((made as CoachGoalDto).id);
      }}
    />
  ) : <StandingAct icon={PlusIcon} onClick={() => setAdding(true)}>{t("coach.path.goals.new")}</StandingAct>;

  if (path.goal && !goals.length) return <div className="coach-week-foot">{add}</div>;
  if (!path.goal && !kept.length) {
    return (
      <div className="coach-path-stack">
        <p className="standing-note">{t("coach.path.goals.none")}</p>
        {adding ? add : (
          <div className="standing-acts">
            {add}
            <StandingAct onClick={() => props.write({ text: t("coach.path.goals.talkText") })}>{t("coach.path.goals.talk")}</StandingAct>
          </div>
        )}
        {archive && <StandingFolds>{archive}</StandingFolds>}
      </div>
    );
  }
  return (
    <StandingTopic className="coach-week" title={t(path.goal ? "coach.path.goals.others" : "coach.path.goals")}>
      <StandingFolds>
        {kept.map(row)}
        {archive}
        <li className="coach-week-foot">{add}</li>
      </StandingFolds>
    </StandingTopic>
  );
}
