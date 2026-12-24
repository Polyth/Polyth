import { useState, type ReactNode } from "react";
import type { WebMenuEntry } from "@polyth/web-sdk";
import { StandingAct, StandingLine, StandingLines, StandingLink, StandingMishap, StandingRecord, StandingWait } from "@polyth/standing-chat/widgets";
import type { CoachGoalDto, CoachHeldDto } from "../api.ts";
import { coachLocalDateKey } from "../coachTime.ts";
import { crossedMark, type Mark } from "../celebrate.ts";
import { MeasureChart, useLabels } from "../MeasureChart.tsx";
import { MeasureLog } from "../MeasureLog.tsx";
import { byDay, measured } from "../measureModel.ts";
import type { CoachPageProps } from "../pages.ts";
import { leadsTo, milestoneRows, type Leads } from "../pathModel.ts";
import { measureProgress } from "../planModel.ts";
import { t } from "../strings.ts";
import { useFocusBack } from "../useFocusBack.ts";
import { GoalForm, hasUnsaved, type GoalPatch } from "./GoalForm.tsx";
import { DoneIcon } from "../pieceIcons.ts";
import { More } from "./More.tsx";
import type { PathState } from "./usePath.ts";
import { oneStop } from "../../src/sentence.ts";
import { oneEnd } from "./waits.ts";

const MILE = { 25: "coach.path.mile.quarter", 50: "coach.path.mile.half", 75: "coach.path.mile.most", 100: "coach.path.mile.whole" } as const;
const bare = (text: string): string => text.trim().replace(/[.!…]+$/, "");

/** All the marks on the way; a reached one leads to its day. */
function Marks({ way, open }: { way: NonNullable<PathState["way"]>; open: CoachPageProps["open"] }): ReactNode {
  const labels = useLabels();
  return (
    <StandingLines label={t("coach.path.milestones")}>
      {milestoneRows(way).map(({ pct, value, reached, dateKey }) => {
        const name = t(MILE[pct as keyof typeof MILE] ?? MILE[100]);
        return (
          <StandingLine key={pct} name={measured(value, way.measure.unit)}>
            {reached && dateKey ? <StandingLink onClick={() => open({ day: dateKey })}>{t("coach.path.mile.on", { name, date: labels.date(dateKey) })}</StandingLink> : name}
          </StandingLine>
        );
      })}
    </StandingLines>
  );
}

/** The goal the page is about now: its words, its way, and what can be done with it. */
export function GoalPart({ path, goal, held, today, timeZone, props }: {
  path: PathState;
  goal: CoachGoalDto;
  held: ReadonlyMap<string, CoachHeldDto>;
  today: string;
  timeZone: string;
  props: CoachPageProps;
}): ReactNode {
  const labels = useLabels();
  const { api, ui } = props;
  const { Button } = ui;
  const [mode, setMode] = useState<null | "log" | "title" | "measure">(() => (hasUnsaved(goal.id) ? "title" : null));
  const [failed, setFailed] = useState(false);
  const [marks, setMarks] = useState(false);
  const [logged, setLogged] = useState<{ value: number; mark: Mark | null } | null>(null);
  const { measure } = goal;
  const way = path.way;
  const until = goal.targetAt === undefined ? null : coachLocalDateKey(goal.targetAt, timeZone);

  /** Seen at once; what the server refuses goes back to what it was. */
  const change = (work: () => Promise<unknown>, next: (item: CoachGoalDto) => CoachGoalDto): void => {
    const before = new Map(path.data?.goals.map((item) => [item.id, item]));
    setFailed(false);
    // It stays in view: paused or reached, it would else give its place to another goal under the finger.
    path.pick(goal.id);
    path.revise(next);
    path.run(work).catch(() => { path.revise((item) => before.get(item.id) ?? item); setFailed(true); });
  };
  const setStatus = (status: CoachGoalDto["status"]): void => change(() => api.updateGoal(goal.id, { status }), (item) => (item.id === goal.id ? { ...item, status } : item));
  const setMain = (main: boolean): void => change(
    () => (main ? api.setPrimaryGoal(goal.id) : api.clearPrimaryGoal()),
    (item) => ({ ...item, priority: main && item.id === goal.id ? 3 : item.priority === 3 ? 2 : item.priority }),
  );
  const save = (patch: GoalPatch): Promise<void> => path.run(() => api.updateGoal(goal.id, patch));
  const log = async (value: number): Promise<void> => {
    const at = (current: number | undefined): number => measureProgress({ ...measure!, current: current ?? measure!.baseline });
    await path.run(() => api.logMeasure(goal.id, value));
    setLogged({ value, mark: crossedMark(at(measure!.current), at(value)) });
    rest();
  };

  /** Back to the reading, and the keyboard with it. */
  const focusBack = useFocusBack(() => document.getElementById("coach-path-goal"));
  const rest = (): void => { focusBack(); setMode(null); };

  const main = goal.priority === 3;
  const active = goal.status === "active";
  const several = (path.data?.goals ?? []).filter(({ status }) => status === "active").length > 1;
  const entries: WebMenuEntry[] = [
    { id: "edit", label: t("coach.path.edit"), onSelect: () => setMode("title") },
    { id: "discuss", label: t("coach.path.discuss"), onSelect: () => props.write({ text: t("coach.path.aboutGoal", { title: goal.title }) }) },
    ...(active && !measure ? [{ id: "measure", label: t("coach.path.addMeasure"), onSelect: () => setMode("measure") }] : []),
    "separator",
    ...(active ? [{ id: "main", label: t(main ? "coach.path.clearMain" : "coach.path.makeMain"), onSelect: () => setMain(!main) }] : []),
    active ? { id: "pause", label: t("coach.path.pause"), onSelect: () => setStatus("paused") } : { id: "resume", label: t("coach.path.resume"), onSelect: () => setStatus("active") },
    ...(goal.status === "completed" ? [] : [{ id: "complete", label: t("coach.path.complete"), onSelect: () => setStatus("completed") }]),
    ...(goal.status === "cancelled" ? [] : [{ id: "archive", label: t("coach.path.archive"), onSelect: () => setStatus("cancelled") }]),
  ];
  // Said only when it tells something: which of several it is, by when, or that it rests.
  const kicker = goal.status === "paused" ? t("coach.path.paused") : goal.status === "completed" ? t("coach.path.reachedGoal") : goal.status === "cancelled" ? t("coach.path.archived")
    : until ? t("coach.path.goalUntil", { date: labels.date(until) }) : main && several ? t("coach.path.goalNow") : null;

  if (mode === "title" || mode === "measure") return <GoalForm goal={goal} ui={ui} focus={mode} onSave={save} onClose={rest} />;

  const points = byDay((way?.series ?? []).map(({ dateKey, value }) => ({ day: dateKey, value })));
  const items = [...(path.data?.routines ?? []), ...(path.data?.tasks ?? [])];
  const leads: Leads | null = way && points.length && active ? leadsTo(way, goal.id, held, items, path.data?.about ?? null) : null;
  const unit = measure?.unit;
  const sentence = !leads || leads.kind === "quiet" ? null
    : leads.kind === "date" ? oneEnd(t("coach.path.leads.date", { target: measured(measure!.target, unit), date: labels.date(leads.day) }))
      : leads.kind === "held" ? oneEnd(t(leads.reviewOn && leads.reviewOn > today ? "coach.path.leads.heldUntil" : "coach.path.leads.held", {
        reason: bare(leads.reason).replace(/^./, (first) => first.toLocaleLowerCase()), date: leads.reviewOn ? labels.date(leads.reviewOn) : "",
      }))
        : t(`coach.path.leads.${leads.kind}`);
  const nearest = way?.current == null ? undefined : milestoneRows(way).find(({ next }) => next);
  const about = goal.why || goal.desiredOutcome;
  const [first, last] = [points[0], points[points.length - 1]];
  return (
    <section className="coach-path-goal" aria-labelledby="coach-path-goal">
      <div className="coach-path-title">
        <div>
          {kicker && <p className="standing-kicker">{kicker}</p>}
          <h2 className="standing-big" id="coach-path-goal" tabIndex={-1}>{goal.title}</h2>
        </div>
        <More ui={ui} label={t("coach.path.more", { title: goal.title })} title={goal.title} entries={entries} />
      </div>
      {about && <p className="standing-note">{about}</p>}
      {failed && <StandingMishap>{t("coach.path.failed")}</StandingMishap>}
      {sentence && <p className="coach-goes">{sentence}</p>}
      {measure && first && last && (
        <MeasureChart
          points={points} {...(unit ? { unit } : {})} target={measure.target} {...(until ? { until } : {})}
          {...(leads?.kind === "date" ? { ahead: { day: leads.day, value: measure.target } } : {})}
          summary={t("coach.path.chart", { title: measure.label, from: measured(first.value, unit), start: labels.date(first.day), to: measured(last.value, unit), end: labels.date(last.day), target: measured(measure.target, unit) })}
          onDay={(day) => props.open({ day })}
        />
      )}
      {measure && !way && (path.wayFailed
        ? <StandingMishap actions={<StandingAct onClick={() => void path.reload()}>{t("coach.path.retry")}</StandingAct>}>{t("coach.path.loadFailed2")}</StandingMishap>
        : <StandingWait lines={4} />)}
      {measure && way && !points.length && <p className="standing-note">{t("coach.path.noResults")}</p>}
      {logged && mode !== "log" && (
        <div role="status">
          <StandingRecord icon={DoneIcon}>
            <b>{t("coach.path.logged")}</b> {oneStop(logged.mark ? t("coach.path.loggedMile", { value: measured(logged.value, unit), mile: t(MILE[logged.mark]) }) : `${measured(logged.value, unit)}.`)}
          </StandingRecord>
        </div>
      )}
      {measure && mode === "log" && <MeasureLog goal={{ id: goal.id, title: goal.title, measure }} onSave={log} onCancel={rest} />}
      {measure && mode !== "log" && (
        <div className="coach-way-foot">
          {active && (
            <div className="standing-acts">
              {leads?.kind === "reached" && <Button variant="quiet" onClick={() => setStatus("completed")}>{t("coach.path.complete")}</Button>}
              <Button variant="quiet" onClick={() => { setLogged(null); setMode("log"); }}>{t("coach.path.log")}</Button>
            </div>
          )}
          {!!way?.milestones.length && (
            <StandingLink aria-expanded={marks} onClick={() => setMarks(!marks)}>
              {nearest ? t("coach.path.mile.next", { value: measured(nearest.value, unit), left: t("coach.path.mile.left", { left: measured(Math.abs(nearest.value - way.current!)) }) }) : t("coach.path.milestones")}
            </StandingLink>
          )}
        </div>
      )}
      {marks && way && mode !== "log" && <Marks way={way} open={props.open} />}
    </section>
  );
}
