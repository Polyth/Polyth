import { useRef, useState, type ReactNode } from "react";
import { StandingAct, StandingFold, StandingLine, StandingLines, StandingMishap } from "@polyth/standing-chat/widgets";
import type { CoachRoutineDto } from "../api.ts";
import type { CoachPageProps } from "../pages.ts";
import { minutesText, rhythmText, stepText } from "../practiceText.ts";
import { useWork } from "../stream/act.ts";
import { t } from "../strings.ts";
import { useFocusBack } from "../useFocusBack.ts";
import type { PlanRow } from "../weekModel.ts";
import { PracticeForm } from "./PracticeForm.tsx";
import type { PathState } from "./usePath.ts";
import { liftText, waitsText } from "./waits.ts";
import { WeekCell } from "./WeekCell.tsx";

/** A practice: its week, and opened, its steps and what can be done with it. Taken out, it keeps its place with the way back. */
export function PracticeRow({ row, practice, removed, now, today, date, path, props, onRemoved }: {
  row: PlanRow;
  practice: CoachRoutineDto;
  removed: boolean;
  now: number;
  today: string;
  date(day: string): string;
  path: PathState;
  props: CoachPageProps;
  onRemoved(): void;
}): ReactNode {
  const { api, ui, write, release } = props;
  const { title, held } = row;
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const work = useWork();
  const line = useRef<HTMLLIElement>(null);
  const focusBack = useFocusBack(() => line.current?.querySelector("button"));
  const failed = work.failed && <StandingMishap>{t("coach.path.failed")}</StandingMishap>;

  const setStatus = (status: "active" | "archived"): void => work.run(async () => {
    await path.run(() => api.updateRoutine(practice.id, { status }));
    focusBack();
    if (status === "archived") onRemoved();
  });
  if (removed) {
    return (
      <li ref={line}>
        <div className="coach-week-step"><WeekCell title={title} about={t("coach.path.practice.removed")} /></div>
        <div className="coach-week-held"><StandingAct disabled={work.busy} onClick={() => setStatus("active")}>{t("coach.path.task.back")}</StandingAct></div>
        {failed}
      </li>
    );
  }
  if (editing) {
    return (
      <li ref={line} className="coach-path-open">
        <PracticeForm
          practice={practice} ui={ui} onSave={(patch) => path.run(() => api.updateRoutine(practice.id, patch))}
          onClose={() => { focusBack(); setEditing(false); }}
        />
      </li>
    );
  }
  const rhythm = rhythmText({ ...practice });
  const better = held && <StandingAct onClick={() => release(practice.id)}>{liftText(held, "coach.path.practice.better")}</StandingAct>;
  return (
    <li ref={line}>
      <StandingFold open={open} onToggle={() => setOpen(!open)} whole={<WeekCell title={title} about={held ? waitsText(held, today, date) : rhythm} marks={row.marks} now={now} />}>
        <div className="coach-path-stack">
          {held && <p className="standing-note">{rhythm}</p>}
          {!!practice.steps?.length && (
            <StandingLines>
              {practice.steps.map((step, index) => <StandingLine key={index} name={step.title}>{stepText(step)}</StandingLine>)}
            </StandingLines>
          )}
          {practice.easy && <p className="standing-note">{t("coach.path.practice.easy", { minutes: minutesText(practice.easy.minutes), summary: practice.easy.summary })}</p>}
          <div className="standing-acts">
            {better}
            <StandingAct disabled={work.busy} onClick={() => setEditing(true)}>{t("coach.path.edit")}</StandingAct>
            <StandingAct disabled={work.busy} onClick={() => setStatus("archived")}>{t("coach.path.practice.remove")}</StandingAct>
            <StandingAct onClick={() => write({ text: t("coach.path.aboutPractice", { title }) })}>{t("coach.path.discuss")}</StandingAct>
          </div>
          {failed}
        </div>
      </StandingFold>
      {!open && better && <div className="coach-week-held">{better}</div>}
    </li>
  );
}
