// What can be done with one thing of the day besides doing it: move it, be
// reminded, change its words, skip it with a reason. The same menu for a row
// of the day and for the practice offered first.
import { useState, type FormEvent, type ReactNode } from "react";
import type { WebMenuEntry, WebMenuTriggerProps } from "@polyth/web-sdk";
import { StandingAct, useStanding } from "@polyth/standing-chat/widgets";
import { EllipsisGlyph } from "../glyphs.tsx";
import { coachLocalDateKey, coachLocalEpoch, coachMinuteOfDay, coachMove, type CoachMoveRequest } from "../coachTime.ts";
import { currentReminderChoice, reminderChoiceAt, type FeedRow } from "../dayFeed.ts";
import { t } from "../strings.ts";
import { useCoachStream } from "./context.ts";

const clockText = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

/**
 * The `dueAt` an edit form's time field asks for, on the task's planned day in
 * the person's zone: `undefined` when nothing changed, `null` to clear it.
 */
export function editedDueAt(
  time: string, current: { dueAt?: number; plannedFor?: number }, timeZone: string, now = Date.now(),
): number | null | undefined {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return time === "" && current.dueAt !== undefined ? null : undefined;
  const day = coachLocalDateKey(current.dueAt ?? current.plannedFor ?? now, timeZone);
  const next = coachLocalEpoch(day, Number(match[1]) * 60 + Number(match[2]), timeZone);
  return next === current.dueAt ? undefined : next;
}

const REASONS = ["time", "strength", "later"] as const;

export function useRowActions(row: FeedRow): { entries: WebMenuEntry[]; form: ReactNode } {
  const { compose } = useStanding();
  const { client, ui, day, tell, decline, done, hurts, openGoal } = useCoachStream();
  const { TextInput } = ui;
  const [mode, setMode] = useState<null | "edit" | "day" | "remind">(null);
  const [value, setValue] = useState("");
  const [time, setTime] = useState("");
  const { timeZone, today } = day;
  const isTask = row.kind === "task";
  const say = (text: string): void => tell(row.key, text);

  const report = (result: { ok: boolean; reminderCleared: boolean }, failed: string): void => {
    if (!result.ok) say(failed);
    else if (result.reminderCleared) say(t("coach.day.reminderCleared"));
  };
  const move = (request: CoachMoveRequest): void => {
    const target = coachMove(timeZone, request, row.dueAt === undefined ? {} : { dueAt: row.dueAt });
    void client.move(row.id, target).then((result) => report(result, t("coach.day.moveFailed")));
  };
  const remind = (at: string | null): void => {
    void client.setReminder(row.id, at).then((ok) => { if (!ok) say(t("coach.day.reminderFailed")); });
  };
  const choice = currentReminderChoice(row.reminderAt, row.dueAt);
  const relative = (id: "at-time" | "ten-before" | "hour-before", label: string): WebMenuEntry => {
    const at = reminderChoiceAt(id, row.dueAt ?? 0);
    return { id, label, kind: "radio", checked: choice === id, disabled: Date.parse(at) <= day.now, onSelect: () => remind(at) };
  };
  const open = (next: typeof mode, text = ""): void => { setValue(text); setMode(next); };

  const entries: WebMenuEntry[] = [
    ...(isTask ? [
      { id: "later", label: t("coach.day.laterToday"), onSelect: () => move("later") },
      { id: "tomorrow", label: t("coach.day.tomorrow"), onSelect: () => move("tomorrow") },
      { id: "week", label: t("coach.day.nextWeek"), onSelect: () => move("week") },
      { id: "pick-day", label: t("coach.day.pickDay"), onSelect: () => open("day") },
      "separator" as const,
      {
        id: "remind", label: t("coach.day.remindMe"), onSelect: () => {}, entries: [
          ...(row.dueAt !== undefined ? [
            relative("at-time", `${t("coach.day.remindAtTime")}, ${row.time || clockText(coachMinuteOfDay(row.dueAt, timeZone))}`),
            relative("ten-before", t("coach.day.remindTen")),
            relative("hour-before", t("coach.day.remindHour")),
          ] : []),
          { id: "remind-pick", label: t("coach.day.remindPick"), kind: "radio" as const, checked: choice === "custom", onSelect: () => open("remind") },
          { id: "remind-none", label: t("coach.day.remindNone"), kind: "radio" as const, checked: choice === "none", onSelect: () => remind(null) },
        ],
      },
      { id: "edit", label: t("coach.day.edit"), onSelect: () => { setTime(row.dueAt === undefined ? "" : clockText(coachMinuteOfDay(row.dueAt, timeZone))); open("edit", row.title); } },
    ] : [{ id: "done", label: t("coach.stream.row.done"), onSelect: () => done(row) }]),
    { id: "ask", label: t("coach.day.askAbout"), onSelect: () => compose({ text: t("coach.stream.row.about", { title: row.title }) }) },
    ...(row.goalId ? [{ id: "goal", label: t("coach.day.openGoal"), onSelect: openGoal }] : []),
    "separator",
    {
      id: "skip", label: t("coach.stream.row.skip"), onSelect: () => {}, entries: [
        ...REASONS.map((reason) => ({ id: `skip-${reason}`, label: t(`coach.stream.reason.${reason}`), onSelect: () => decline(row, t(`coach.stream.reason.${reason}`)) })),
        { id: "skip-hurts", label: t("coach.stream.reason.hurts"), onSelect: () => hurts(row) },
        { id: "skip-plain", label: t("coach.stream.reason.none"), onSelect: () => decline(row) },
      ],
    },
  ];

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const text = value.trim();
    if (!text) return;
    if (mode === "edit") {
      const dueAt = editedDueAt(time, { ...(row.dueAt === undefined ? {} : { dueAt: row.dueAt }), ...(row.plannedFor === undefined ? {} : { plannedFor: row.plannedFor }) }, timeZone);
      const patch = { ...(text !== row.title ? { title: text } : {}), ...(dueAt !== undefined ? { dueAt } : {}) };
      if (Object.keys(patch).length) void client.edit(row.id, patch).then((result) => report(result, t("coach.day.editFailed")));
    } else if (mode === "day") {
      move({ day: text });
    } else {
      const [date, clock = ""] = text.split("T");
      const [h, m] = clock.split(":").map(Number);
      if (date && Number.isFinite(h) && Number.isFinite(m)) remind(new Date(coachLocalEpoch(date, h! * 60 + m!, timeZone)).toISOString());
    }
    setMode(null);
  };
  const escape = (event: { key: string }): void => { if (event.key === "Escape") setMode(null); };
  const form = mode && (
    <form className="coach-row-form" onSubmit={submit} aria-label={row.title}>
      <TextInput
        autoFocus value={value} maxLength={240} onKeyDown={escape}
        type={mode === "edit" ? "text" : mode === "day" ? "date" : "datetime-local"} {...(mode === "day" ? { min: today } : {})}
        aria-label={t(mode === "edit" ? "coach.day.edit" : mode === "day" ? "coach.day.pickDay" : "coach.day.remindPick")}
        onChange={(event: { target: { value: string } }) => setValue(event.target.value)}
      />
      {mode === "edit" && (
        <TextInput type="time" aria-label={t("coach.day.time")} value={time} onKeyDown={escape} onChange={(event: { target: { value: string } }) => setTime(event.target.value)} />
      )}
      <div className="standing-acts">
        <StandingAct type="submit" disabled={!value.trim()}>{t("coach.day.save")}</StandingAct>
        <StandingAct onClick={() => setMode(null)}>{t("coach.day.cancel")}</StandingAct>
      </div>
    </form>
  );
  return { entries, form };
}

/** The name itself opens the menu: one target as wide as the words, with a quiet sign that there is more. */
export function RowMenu({ row, entries, children }: { row: FeedRow; entries: WebMenuEntry[]; children?: ReactNode }) {
  const { Menu } = useCoachStream().ui;
  return (
    <Menu label={t("coach.stream.row.more", { title: row.title })} title={row.title} entries={entries} align={children ? "start" : "end"} phonePresentation="popover">
      {(trigger: WebMenuTriggerProps) => (
        <button {...trigger} type="button" className="coach-row-more" aria-label={t("coach.stream.row.more", { title: row.title })}>
          {children}<EllipsisGlyph />
        </button>
      )}
    </Menu>
  );
}
