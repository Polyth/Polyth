import type { ReactNode } from "react";
import { StandingAct, StandingFold, StandingFolds, StandingLine, StandingLines, StandingTopic } from "@polyth/standing-chat/widgets";
import type { CoachHeldDto, CoachRoutineDto } from "../api.ts";
import { useLabels } from "../MeasureChart.tsx";
import type { CoachPageProps } from "../pages.ts";
import { formatClock } from "../parts.tsx";
import { weekdayName } from "../pathModel.ts";
import { practiceView, stepAmount } from "../planModel.ts";
import { t } from "../strings.ts";
import { liftText, waitsText } from "./waits.ts";

const minutes = (n: number): string => t("coach.run.minutes", { n: Math.round(n * 10) / 10 }).replace(" ", "\u00a0");

/** "Вівторок, четвер, неділя": a few days are named in full; more of them read better short. */
function daysInWords(cadence: unknown): string | null {
  const { kind, days } = (cadence ?? {}) as { kind?: unknown; days?: unknown };
  if (kind !== "weekly" || !Array.isArray(days) || !days.length || days.length > 3) return null;
  const words = [...new Set(days as number[])].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((day) => weekdayName(day)).join(", ");
  return words.replace(/^./u, (first) => first.toLocaleUpperCase());
}

export function rhythmText(source: Record<string, unknown>): string {
  const view = practiceView(source);
  const time = formatClock(view.minuteOfDay);
  const cadence = daysInWords(source.cadence) ?? view.cadence;
  const rhythm = cadence && time ? t("coach.path.practice.at", { rhythm: cadence, time }) : cadence ?? time;
  return [rhythm, view.minutes ? minutes(view.minutes) : null].filter(Boolean).join(", ");
}

export function PracticesPart({ routines, held, today, props }: { today: string; routines: readonly CoachRoutineDto[]; held: ReadonlyMap<string, CoachHeldDto>; props: CoachPageProps }): ReactNode {
  const labels = useLabels();
  return (
    <StandingTopic title={t("coach.path.practicesNow")}>
      {!routines.length && <p className="standing-note">{t("coach.path.practicesNone")}</p>}
      {!!routines.length && (
        <StandingFolds>
          {routines.map((routine) => {
            const waits = held.get(routine.id);
            return (
              <li key={routine.id}>
                <StandingFold title={routine.title} gist={rhythmText({ ...routine })}>
                  <div className="coach-path-practice">
                    <p className="standing-note">{rhythmText({ ...routine })}</p>
                    {!!routine.steps?.length && (
                      <StandingLines>
                        {routine.steps.map((step, index) => (
                          <StandingLine key={index} name={step.title}>
                            {[step.minutes && step.minutes < 1 ? t("coach.path.practice.seconds", { n: Math.round(step.minutes * 60) }) : stepAmount(step), step.cue].filter(Boolean).join(". ")}
                          </StandingLine>
                        ))}
                      </StandingLines>
                    )}
                    {routine.easy && <p className="standing-note">{t("coach.path.practice.easy", { minutes: minutes(routine.easy.minutes), summary: routine.easy.summary })}</p>}
                    <div className="standing-acts"><StandingAct onClick={() => props.write({ text: t("coach.path.aboutPractice", { title: routine.title }) })}>{t("coach.path.discuss")}</StandingAct></div>
                  </div>
                </StandingFold>
                {waits && (
                  <div className="coach-path-held">
                    <p>{waitsText(waits, today, labels.date)}</p>
                    <StandingAct onClick={() => props.release(routine.id)}>{liftText(waits, "coach.path.practice.better")}</StandingAct>
                  </div>
                )}
              </li>
            );
          })}
        </StandingFolds>
      )}
      <div className="standing-acts"><StandingAct onClick={() => props.write({ text: t("coach.path.practice.changeText") })}>{t("coach.path.practice.change")}</StandingAct></div>
    </StandingTopic>
  );
}
