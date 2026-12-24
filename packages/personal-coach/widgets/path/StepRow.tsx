import { useEffect, useRef, useState, type ReactNode } from "react";
import type { WebMenuEntry } from "@polyth/web-sdk";
import { StandingAct, StandingEdit, StandingMishap } from "@polyth/standing-chat/widgets";
import type { CoachCommitmentDto } from "../api.ts";
import { coachMove, type CoachMoveRequest } from "../coachTime.ts";
import type { CoachPageProps } from "../pages.ts";
import { useWork } from "../stream/act.ts";
import { t } from "../strings.ts";
import { useFocusBack } from "../useFocusBack.ts";
import type { PlanRow } from "../weekModel.ts";
import { More } from "./More.tsx";
import type { PathState } from "./usePath.ts";
import { WeekCell } from "./WeekCell.tsx";
import { atStart, whenText } from "./when.ts";

const REASONS = [["time", "coach.path.task.skipTime"], ["large", "coach.path.task.skipLarge"], ["other", "coach.path.task.skipOther"]] as const;

/** The day by hand, in the line it is about. */
function DayField({ ui, label, value, min, onPick, onCancel }: { ui: CoachPageProps["ui"]; label: string; value: string; min: string; onPick(day: string): void; onCancel(): void }): ReactNode {
  const { TextInput } = ui;
  const [day, setDay] = useState(value);
  const field = useRef<HTMLDivElement>(null);
  // A frame later: the menu that led here gives the focus back to its button first.
  useEffect(() => { const id = requestAnimationFrame(() => field.current?.querySelector("input")?.focus()); return () => cancelAnimationFrame(id); }, []);
  const pick = (): void => { if (day && day >= min) onPick(day); };
  return (
    <div ref={field} className="coach-path-day">
      <TextInput
        type="date" min={min} value={day} aria-label={label} onChange={(event) => setDay(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel(); }
          if (event.key === "Enter") { event.preventDefault(); pick(); }
        }}
      />
      <StandingAct disabled={!day || day < min} onClick={pick}>{t("coach.path.form.save")}</StandingAct>
      <StandingAct onClick={onCancel}>{t("coach.path.form.cancel")}</StandingAct>
    </div>
  );
}

/** A step towards the goal. Done or skipped here, it keeps its place with what came of it. */
export function StepRow({ row, step, past, now, today, date, path, timeZone, props, onPast }: {
  row: PlanRow;
  step: CoachCommitmentDto;
  past?: "done" | "skipped";
  now: number;
  today: string;
  date(day: string): string;
  path: PathState;
  timeZone: string;
  props: CoachPageProps;
  onPast(how: "done" | "skipped"): void;
}): ReactNode {
  const { api, ui, write } = props;
  const { title } = row;
  const [open, setOpen] = useState<"words" | "day" | null>(null);
  const work = useWork();
  const line = useRef<HTMLLIElement>(null);
  const focusBack = useFocusBack(() => line.current?.querySelector("button") ?? line.current);
  const close = (): void => { focusBack(); setOpen(null); };

  const move = (request: CoachMoveRequest): void => {
    const target = coachMove(timeZone, request, step.dueAt === undefined ? {} : { dueAt: step.dueAt });
    work.run(() => path.run(() => api.rescheduleCommitment(step.id, target.plannedFor, target.dueAt)));
  };
  const finish = (how: "done" | "skipped", reason?: string): void => work.run(async () => {
    await path.run(() => (how === "done" ? api.completeCommitment(step.id) : api.skipCommitment(step.id, reason)));
    focusBack();
    onPast(how);
  });
  const entries: WebMenuEntry[] = [
    { id: "done", label: t("coach.path.task.done"), onSelect: () => finish("done") },
    { id: "discuss", label: t("coach.path.discuss"), onSelect: () => write({ text: t("coach.path.aboutTask", { title }) }) },
    { id: "words", label: t("coach.path.task.edit"), onSelect: () => setOpen("words") },
    "separator",
    ...(row.day === today ? [] : [{ id: "today", label: t("coach.path.task.today"), onSelect: () => move({ day: today }) }]),
    { id: "tomorrow", label: t("coach.path.task.tomorrow"), onSelect: () => move("tomorrow") },
    { id: "week", label: t("coach.path.task.week"), onSelect: () => move("week") },
    { id: "day", label: t("coach.path.task.pick"), onSelect: () => setOpen("day") },
    "separator",
    {
      id: "skip", label: t("coach.path.task.skip"), onSelect: () => {}, entries: [
        ...REASONS.map(([id, label]) => ({ id, label: t(label), onSelect: () => finish("skipped", t(label)) })),
        { id: "plain", label: t("coach.path.task.skipPlain"), onSelect: () => finish("skipped") },
      ],
    },
  ];
  if (open === "words") {
    return (
      <li ref={line} className="coach-path-open">
        <StandingEdit label={t("coach.path.task.edit")} value={title} maxLength={240} onCancel={close} onSave={async (words) => { await path.run(() => api.editCommitment(step.id, { title: words })); close(); }} />
      </li>
    );
  }
  const about = past ? t(past === "done" ? "coach.path.task.done" : "coach.path.task.wasSkipped") : row.day ? atStart(whenText(row.day, row.minute, today, date)) : t("coach.path.noDay");
  return (
    <li ref={line} tabIndex={-1}>
      <div className="coach-week-step">
        <WeekCell title={title} about={about} marks={past ? row.marks.map((_, index) => (past === "done" && index === now ? "done" : "rest")) : row.marks} now={now} />
        {!past && <More ui={ui} label={t("coach.path.more", { title })} title={title} entries={entries} disabled={work.busy} />}
      </div>
      {past === "done" && (
        <div className="coach-week-held">
          <StandingAct disabled={work.busy} onClick={() => work.run(async () => { await path.run(() => api.reopenCommitment(step.id)); focusBack(); })}>{t("coach.path.task.back")}</StandingAct>
        </div>
      )}
      {open === "day" && <DayField ui={ui} label={t("coach.path.task.pick")} value={row.day ?? today} min={today} onCancel={close} onPick={(day) => { move({ day }); close(); }} />}
      {work.failed && <StandingMishap>{t("coach.path.failed")}</StandingMishap>}
    </li>
  );
}
