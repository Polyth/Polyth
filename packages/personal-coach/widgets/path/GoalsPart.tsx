import { useState, type ReactNode } from "react";
import { StandingAct, StandingEdit, StandingFold, StandingLine, StandingLines, StandingLink, StandingTopic } from "@polyth/standing-chat/widgets";
import type { CoachGoalDto } from "../api.ts";
import { useLabels } from "../MeasureChart.tsx";
import { measured } from "../measureModel.ts";
import type { CoachPageProps } from "../pages.ts";
import { milestoneRows } from "../pathModel.ts";
import { t } from "../strings.ts";
import { MILE } from "./GoalPart.tsx";
import { PlusIcon } from "../pieceIcons.ts";
import type { PathState } from "./usePath.ts";

export function MilesPart({ way, props }: { way: NonNullable<PathState["way"]>; props: CoachPageProps }): ReactNode {
  const labels = useLabels();
  const rows = milestoneRows(way);
  if (!rows.length) return null;
  const { unit } = way.measure;
  return (
    <StandingTopic title={t("coach.path.milestones")}>
      <StandingLines>
        {rows.map((row) => {
          const name = t(MILE[row.pct as keyof typeof MILE] ?? MILE[100]);
          return (
            <StandingLine key={row.pct} name={measured(row.value, unit)}>
              {row.reached && row.dateKey
                ? <StandingLink onClick={() => props.open({ day: row.dateKey! })}>{t("coach.path.mile.on", { name, date: labels.date(row.dateKey) })}</StandingLink>
                : row.next && way.current !== null
                  ? t("coach.path.mile.on", { name, date: t("coach.path.mile.left", { left: measured(Math.abs(row.value - way.current), unit) }) })
                  : name}
            </StandingLine>
          );
        })}
      </StandingLines>
    </StandingTopic>
  );
}

const ORDER = { active: 0, paused: 1, completed: 2, cancelled: 3 } as const;

export function GoalsPart({ path, props }: { path: PathState; props: CoachPageProps }): ReactNode {
  const [adding, setAdding] = useState(false);
  const goals = [...(path.data?.goals ?? [])].sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.priority - a.priority);
  const show = (goal: CoachGoalDto): void => {
    path.pick(goal.id);
    // To the top, where it now stands.
    requestAnimationFrame(() => { const title = document.getElementById("coach-path-goal"); title?.focus({ preventScroll: true }); title?.scrollIntoView({ block: "center" }); });
  };
  const state = (goal: CoachGoalDto): string => (goal.status === "active" ? t("coach.path.now") : goal.status === "paused" ? t("coach.path.paused") : goal.status === "completed" ? t("coach.path.reachedGoal") : t("coach.path.archived"));
  const line = (goal: CoachGoalDto): ReactNode => (
    <StandingLine
      key={goal.id} name={goal.title}
      action={goal.id === path.goal?.id
        ? <span className="standing-kicker">{t("coach.path.goals.shown")}</span>
        : <StandingAct aria-label={t("coach.path.goals.open", { title: goal.title })} onClick={() => show(goal)}>{t("coach.path.goals.show")}</StandingAct>}
    >{state(goal)}</StandingLine>
  );
  const kept = goals.filter(({ status }) => status !== "cancelled");
  const archived = goals.filter(({ status }) => status === "cancelled");
  const talk = <StandingAct onClick={() => props.write({ text: t("coach.path.goals.talkText") })}>{t("coach.path.goals.talk")}</StandingAct>;
  return (
    <StandingTopic title={t("coach.path.goals")}>
      {kept.length ? <StandingLines>{kept.map(line)}</StandingLines> : <p className="standing-note">{t("coach.path.goals.none")}</p>}
      {!!archived.length && <StandingFold title={t("coach.path.goals.archive")} quiet><StandingLines>{archived.map(line)}</StandingLines></StandingFold>}
      {adding ? (
        <StandingEdit
          label={t("coach.path.goals.newLabel")} placeholder={t("coach.path.goals.newLabel")} value="" maxLength={240} onCancel={() => setAdding(false)}
          onSave={async (title) => {
            let made: CoachGoalDto | null = null;
            await path.run(async () => { made = await props.api.createGoal({ title }); });
            setAdding(false);
            if (made) show(made);
          }}
        />
      ) : <div className="standing-acts"><StandingAct icon={PlusIcon} onClick={() => setAdding(true)}>{t("coach.path.goals.new")}</StandingAct>{!kept.length && talk}</div>}
    </StandingTopic>
  );
}
