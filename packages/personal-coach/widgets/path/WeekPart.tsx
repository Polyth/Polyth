// Everything that is done for the goal, once: a row each, with its days on one grid.
import { useRef, useState, type ReactNode } from "react";
import { StandingAct, StandingEdit, StandingFolds, StandingTopic } from "@polyth/standing-chat/widgets";
import type { CoachGoalDto } from "../api.ts";
import { coachMinuteOfDay } from "../coachTime.ts";
import { useLabels } from "../MeasureChart.tsx";
import type { CoachPageProps } from "../pages.ts";
import { PlusIcon } from "../pieceIcons.ts";
import { t } from "../strings.ts";
import { daysOfWeek, inOrder, nextOf, type PlanRow, type WeekPlan } from "../weekModel.ts";
import { PracticeRow } from "./PracticeRow.tsx";
import { StepRow } from "./StepRow.tsx";
import type { PathState } from "./usePath.ts";
import { oneEnd } from "./waits.ts";
import { dayLetters, whenText } from "./when.ts";

/** Steps shown before the rest is asked for; practices are always all there. */
const FIRST = 5;
type Past = "done" | "skipped" | "removed";

export function WeekPart({ path, plan, goal, today, timeZone, props }: {
  path: PathState;
  plan: WeekPlan;
  goal: CoachGoalDto | undefined;
  today: string;
  timeZone: string;
  props: CoachPageProps;
}): ReactNode {
  const { date } = useLabels();
  const { api, write } = props;
  const [whole, setWhole] = useState(false);
  const [adding, setAdding] = useState(false);
  /** Finished or taken out here: each keeps its place, with the way back. */
  const [past, setPast] = useState<ReadonlyArray<{ row: PlanRow; how: Past }>>([]);
  const { rows, done, all } = plan;
  const seen = useRef(new Map<string, number>()).current;
  for (const { key } of rows) if (!seen.has(key)) seen.set(key, seen.size);

  const gone = past.filter(({ row }) => !rows.some(({ key }) => key === row.key));
  const listed = inOrder([...rows, ...gone.map(({ row }) => row)], seen);
  const steps = listed.filter(({ step }) => step);
  const hidden = whole ? [] : steps.slice(FIRST);
  const keep = (row: PlanRow, how: Past): void => setPast((now) => [...now.filter((one) => one.row.key !== row.key), { row, how }]);

  const now = daysOfWeek(today).indexOf(today);
  const next = nextOf(rows, today, coachMinuteOfDay(Date.now(), timeZone));
  const gist = !listed.length ? t("coach.path.week.none") : [
    done ? t("coach.path.week.count", { done, all }) : null,
    next ? oneEnd(t("coach.path.week.next", { when: whenText(next.day, next.minute, today, date) })) : null,
  ].filter(Boolean).join(" ");
  const letters = !!listed.length && (
    <span className="coach-week-days" aria-hidden="true">
      {dayLetters().map((name, index) => <span key={index} data-today={index === now || undefined}>{name}</span>)}
    </span>
  );
  return (
    <StandingTopic className="coach-week" title={t("coach.path.week")} gist={gist} aside={letters}>
      <StandingFolds>
        {listed.filter((row) => !hidden.includes(row)).map((row) => {
          const how = gone.find((one) => one.row.key === row.key)?.how;
          const common = { row, now, today, date, path, props };
          return row.practice
            ? <PracticeRow key={row.key} {...common} practice={row.practice} removed={how === "removed"} onRemoved={() => keep(row, "removed")} />
            : <StepRow key={row.key} {...common} step={row.step!} timeZone={timeZone} {...(how === "done" || how === "skipped" ? { past: how } : {})} onPast={(what) => keep(row, what)} />;
        })}
        {!!hidden.length && <li className="coach-week-foot"><StandingAct onClick={() => setWhole(true)}>{t("coach.path.showRest")}</StandingAct></li>}
        <li className="coach-week-foot">
          {adding && goal ? (
            <StandingEdit
              label={t("coach.path.addStepLabel")} placeholder={t("coach.path.addStepLabel")} value="" maxLength={240} onCancel={() => setAdding(false)}
              onSave={async (title) => { await path.run(() => api.createCommitment({ title, goalId: goal.id })); setWhole(true); setAdding(false); }}
            />
          ) : (
            <>
              {goal?.status === "active" && <StandingAct icon={PlusIcon} onClick={() => setAdding(true)}>{t("coach.path.addStep")}</StandingAct>}
              <StandingAct onClick={() => write({ text: t("coach.path.practice.changeText") })}>{t("coach.path.practice.change")}</StandingAct>
            </>
          )}
        </li>
      </StandingFolds>
    </StandingTopic>
  );
}
