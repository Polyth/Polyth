import { useEffect, useRef, useState, type ReactNode } from "react";
import type { WebMenuEntry } from "@polyth/web-sdk";
import { StandingAct, StandingEdit, StandingLine, StandingLines, StandingMishap, StandingTopic } from "@polyth/standing-chat/widgets";
import { shiftDay } from "@polyth/standing-chat";
import type { CoachCommitmentDto, CoachGoalDto } from "../api.ts";
import { coachMove, type CoachMoveRequest } from "../coachTime.ts";
import { useLabels } from "../MeasureChart.tsx";
import { formatClock } from "../parts.tsx";
import type { CoachPageProps } from "../pages.ts";
import type { NextLine } from "../pathModel.ts";
import { t } from "../strings.ts";
import { PlusIcon } from "../pieceIcons.ts";
import { More } from "./More.tsx";
import type { PathState } from "./usePath.ts";

const FIRST = 5;
const REASONS = [["time", "coach.path.task.skipTime"], ["large", "coach.path.task.skipLarge"], ["other", "coach.path.task.skipOther"]] as const;

/** The day by hand, in the line it is about. */
function DayField({ ui, label, value, min, onPick, onCancel }: { ui: CoachPageProps["ui"]; label: string; value: string; min: string; onPick(day: string): void; onCancel(): void }): ReactNode {
  const { TextInput } = ui;
  const [day, setDay] = useState(value);
  const field = useRef<HTMLSpanElement>(null);
  // A frame later: the menu that led here gives the focus back to its button first.
  useEffect(() => { const id = requestAnimationFrame(() => field.current?.querySelector("input")?.focus()); return () => cancelAnimationFrame(id); }, []);
  const pick = (): void => { if (day && day >= min) onPick(day); };
  return (
    <span ref={field} className="coach-path-day">
      <TextInput
        type="date" min={min} value={day} aria-label={label} onChange={(event) => setDay(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel(); }
          if (event.key === "Enter") { event.preventDefault(); pick(); }
        }}
      />
      <StandingAct disabled={!day || day < min} onClick={pick}>{t("coach.path.form.save")}</StandingAct>
      <StandingAct onClick={onCancel}>{t("coach.path.form.cancel")}</StandingAct>
    </span>
  );
}

export function NextPart({ path, lines, goal, today, timeZone, props }: {
  path: PathState;
  lines: readonly NextLine[];
  goal: CoachGoalDto | undefined;
  today: string;
  timeZone: string;
  props: CoachPageProps;
}): ReactNode {
  const labels = useLabels();
  const { api, ui, write } = props;
  const [all, setAll] = useState(false);
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<{ id: string; what: "words" | "day" } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** Done or skipped here: the words stay in place, with the way back. */
  const [past, setPast] = useState<{ line: NextLine; how: "done" | "skipped" } | null>(null);

  const run = async (id: string, work: () => Promise<unknown>): Promise<boolean> => {
    if (busy) return false;
    setBusy(id); setFailed(null);
    try { await path.run(work); return true; } catch { setFailed(id); return false; } finally { setBusy(null); }
  };
  const move = (task: CoachCommitmentDto, request: CoachMoveRequest): void => {
    const target = coachMove(timeZone, request, task.dueAt === undefined ? {} : { dueAt: task.dueAt });
    void run(task.id, () => api.rescheduleCommitment(task.id, target.plannedFor, target.dueAt));
  };
  const finish = (line: NextLine, how: "done" | "skipped", reason?: string): void => {
    void run(line.key, () => (how === "done" ? api.completeCommitment(line.key) : api.skipCommitment(line.key, reason))).then((ok) => { if (ok) setPast({ line, how }); });
  };
  const entries = (line: NextLine, task: CoachCommitmentDto): WebMenuEntry[] => [
    { id: "done", label: t("coach.path.task.done"), onSelect: () => finish(line, "done") },
    { id: "discuss", label: t("coach.path.discuss"), onSelect: () => write({ text: t("coach.path.aboutTask", { title: line.title }) }) },
    { id: "words", label: t("coach.path.task.edit"), onSelect: () => setOpen({ id: line.key, what: "words" }) },
    "separator",
    ...(line.day === today ? [] : [{ id: "today", label: t("coach.path.task.today"), onSelect: () => move(task, { day: today }) }]),
    { id: "tomorrow", label: t("coach.path.task.tomorrow"), onSelect: () => move(task, "tomorrow") },
    { id: "week", label: t("coach.path.task.week"), onSelect: () => move(task, "week") },
    { id: "day", label: t("coach.path.task.pick"), onSelect: () => setOpen({ id: line.key, what: "day" }) },
    "separator",
    {
      id: "skip", label: t("coach.path.task.skip"), onSelect: () => {}, entries: [
        ...REASONS.map(([id, label]) => ({ id, label: t(label), onSelect: () => finish(line, "skipped", t(label)) })),
        { id: "plain", label: t("coach.path.task.skipPlain"), onSelect: () => finish(line, "skipped") },
      ],
    },
  ];
  const when = ({ day, minute }: NextLine): string => {
    if (!day) return t("coach.path.noDay");
    const name = day === today ? t("coach.path.today") : day === shiftDay(today, 1) ? t("coach.path.tomorrow") : labels.heading(day);
    return [name, formatClock(minute)].filter(Boolean).join(", ");
  };
  const wanted = past && !lines.some(({ key }) => key === past.line.key) ? past : null;
  // What was just finished keeps its place among the lines.
  const listed = wanted ? [...lines, wanted.line].sort((a, b) => (a.day ?? "9999").localeCompare(b.day ?? "9999") || (a.minute ?? 1440) - (b.minute ?? 1440)) : lines;
  const shown = all ? listed : listed.slice(0, FIRST);

  const lineOf = (line: NextLine): ReactNode => {
    const { task } = line;
    if (task && open?.id === line.key && open.what === "words") {
      return (
        <li key={line.key} className="coach-path-open">
          <StandingEdit
            label={t("coach.path.task.edit")} value={line.title} maxLength={240} onCancel={() => setOpen(null)}
            onSave={async (title) => { await path.run(() => api.editCommitment(task.id, { title })); setOpen(null); }}
          />
        </li>
      );
    }
    const finished = wanted?.line.key === line.key ? wanted : null;
    return (
      <StandingLine
        key={line.key} name={finished ? t(finished.how === "done" ? "coach.path.task.wasDone" : "coach.path.task.wasSkipped") : when(line)}
        action={finished
          ? finished.how === "done" && <StandingAct disabled={!!busy} onClick={() => void run(line.key, () => api.reopenCommitment(line.key)).then((ok) => { if (ok) setPast(null); })}>{t("coach.path.task.back")}</StandingAct>
          : task && <More ui={ui} label={t("coach.path.more", { title: line.title })} title={line.title} entries={entries(line, task)} disabled={busy === line.key} />}
      >
        {line.title}
        {task && open?.id === line.key && open.what === "day" && (
          <DayField
            ui={ui} label={t("coach.path.task.pick")} value={line.day ?? today} min={today} onCancel={() => setOpen(null)}
            onPick={(day) => { move(task, { day }); setOpen(null); }}
          />
        )}
        {failed === line.key && <StandingMishap>{t("coach.path.failed")}</StandingMishap>}
      </StandingLine>
    );
  };
  return (
    <StandingTopic title={t("coach.path.next")}>
      {listed.length ? <StandingLines>{shown.map(lineOf)}</StandingLines> : <p className="standing-note">{t("coach.path.nextNone")}</p>}
      {adding && goal ? (
        <StandingEdit
          label={t("coach.path.addStepLabel")} placeholder={t("coach.path.addStepLabel")} value="" maxLength={240} onCancel={() => setAdding(false)}
          onSave={async (title) => { await path.run(() => api.createCommitment({ title, goalId: goal.id })); setAll(true); setAdding(false); }}
        />
      ) : (goal?.status === "active" || listed.length > shown.length) && (
        <div className="standing-acts">
          {listed.length > shown.length && <StandingAct onClick={() => setAll(true)}>{t("coach.path.showRest")}</StandingAct>}
          {goal?.status === "active" && <StandingAct icon={PlusIcon} onClick={() => setAdding(true)}>{t("coach.path.addStep")}</StandingAct>}
        </div>
      )}
    </StandingTopic>
  );
}
