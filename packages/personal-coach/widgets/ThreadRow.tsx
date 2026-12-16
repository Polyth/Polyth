import { useId, useState, type FormEvent, type ReactNode } from "react";
import type { WebMenuEntry, WebMenuTriggerProps } from "@polyth/web-sdk";
import type { CoachJourneyApi } from "./journeyApi.ts";
import type { CoachClient } from "./client.ts";
import { coachLocalDateKey, coachLocalEpoch, coachMinuteOfDay, coachMove, type CoachMoveRequest } from "./coachTime.ts";
import { currentReminderChoice, nb, reminderChoiceAt, rowLabel, type FeedRow } from "./dayFeed.ts";
import type { DayTicks } from "./dayHooks.ts";
import type { RunState } from "./runModel.ts";
import { BellGlyph, CalendarGlyph, CheckGlyph, EllipsisGlyph, RepeatGlyph } from "./glyphs.tsx";
import type { CoachUi } from "./parts.tsx";
import { t } from "./strings.ts";

const NB = " ";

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
  const minute = Number(match[1]) * 60 + Number(match[2]);
  const day = coachLocalDateKey(current.dueAt ?? current.plannedFor ?? now, timeZone);
  const next = coachLocalEpoch(day, minute, timeZone);
  return next === current.dueAt ? undefined : next;
}

/** What a row needs from the page; one object so rows stay small. */
export interface DayCtx {
  api: CoachJourneyApi;
  client: CoachClient;
  ui: CoachUi;
  /** The Coach project's time zone and today's local day (`YYYY-MM-DD`). */
  timeZone: string;
  today: string;
  /** Prefill the composer (absent where there is none: the side pane). */
  ask?: (text: string) => void;
  openGoal?: (goalId: string) => void;
  say(text: string): void;
  ticks: DayTicks;
  /** The step-by-step run (page only): starts, resumes or records a practice from the Next-up card. */
  runner?: RunLauncher;
  /** Carries out an intent a button answered with (`run:<id>:<mode>`, `today`); page only. */
  openIntent?: (intent: string) => void;
}

export interface RunLauncher {
  /** A run of this item stopped earlier today ("Continue later"), or null. */
  paused(row: FeedRow): RunState | null;
  start(row: FeedRow, mode: "full" | "easy"): void;
  resume(row: FeedRow): void;
  /** Records the outcome without a run (an item with no steps or length) and opens the finish screen. */
  finishNow(row: FeedRow, outcome: "done" | "easy"): void;
}

export type RowSection = "earlier" | "timed" | "anytime" | "done" | "upcoming";

function RowMeta({ row }: { row: FeedRow }) {
  const parts: ReactNode[] = [];
  row.meta.forEach((part, index) => {
    parts.push(index === 0 && row.repeat
      ? <span key={`m${index}`}><RepeatGlyph size={14} className="coach-day-inline-glyph" />{nb(part)}</span>
      : nb(part));
  });
  if (row.attention) parts.push(<span key="attn" className="coach-day-attn">{row.attention}</span>);
  const lead = row.time && row.kind !== "event"
    ? <span className="coach-day-mt">{row.bell && <BellGlyph size={14} className="coach-day-inline-glyph" />}{nb(row.time)}{parts.length ? `${NB}·${NB}` : ""}</span>
    : null;
  if (!lead && parts.length === 0) return null;
  return <span className="coach-day-meta">
    {lead}
    {parts.flatMap((part, index) => index === 0 ? [part] : [`${NB}·${NB}`, part])}
  </span>;
}

/**
 * The row's options: the menu entries and the inline form some of them open.
 * One place, so the day thread's rows and the Next-up card offer the same menu.
 */
export function useRowActions(row: FeedRow, ctx: DayCtx, section: RowSection): { entries: WebMenuEntry[]; form: ReactNode } {
  const { TextInput, Button } = ctx.ui;
  const [mode, setMode] = useState<null | "edit" | "day" | "time">(null);
  const [value, setValue] = useState("");
  const [time, setTime] = useState("");
  const formId = useId();
  const { client } = ctx;
  const isTask = row.kind === "task";
  const upcoming = section === "upcoming";

  const report = (result: { ok: boolean; reminderCleared: boolean }, failed: string) => {
    if (!result.ok) ctx.say(failed);
    else if (result.reminderCleared) ctx.say(t("coach.day.reminderCleared"));
  };
  const move = (request: CoachMoveRequest) => {
    const target = coachMove(ctx.timeZone, request, row.dueAt === undefined ? {} : { dueAt: row.dueAt });
    void client.move(row.id, target).then((result) => report(result, t("coach.day.moveFailed")));
  };
  const remind = (at: string | null) => {
    void client.setReminder(row.id, at).then((ok) => { if (!ok) ctx.say(t("coach.day.reminderFailed")); });
  };

  const now = Date.now();
  const choice = currentReminderChoice(row.reminderAt, row.dueAt);
  const relative = (id: "at-time" | "ten-before" | "hour-before", label: string): WebMenuEntry => {
    const at = reminderChoiceAt(id, row.dueAt ?? 0);
    return {
      id, label, kind: "radio", checked: choice === id,
      disabled: Date.parse(at) <= now,
      onSelect: () => remind(at),
    };
  };
  const remindEntries: WebMenuEntry[] = [
    ...(row.dueAt !== undefined ? [
      relative("at-time", `${t("coach.day.remindAtTime")} · ${row.time}`),
      relative("ten-before", t("coach.day.remindTen")),
      relative("hour-before", t("coach.day.remindHour")),
    ] : []),
    { id: "remind-pick", label: t("coach.day.remindPick"), kind: "radio", checked: choice === "custom", onSelect: () => { setValue(""); setMode("time"); } },
    { id: "remind-none", label: t("coach.day.remindNone"), kind: "radio", checked: choice === "none", onSelect: () => remind(null) },
  ];

  const ask: WebMenuEntry = { id: "ask", label: t("coach.day.askAbout"), disabled: !ctx.ask, onSelect: () => ctx.ask?.(t("coach.day.askAboutText", { title: row.title })) };
  const skip: WebMenuEntry = { id: "skip", label: t("coach.day.notDoing"), onSelect: () => { void (isTask ? client.skip(row.id) : client.resolveRoutine(row.id, "skip")); } };
  const goal: WebMenuEntry[] = row.goalId && ctx.openGoal
    ? [{ id: "goal", label: t("coach.day.openGoal"), onSelect: () => ctx.openGoal?.(row.goalId!) }]
    : [];

  const entries: WebMenuEntry[] = !isTask
    ? [ask, ...goal, "separator", skip]
    : [
        upcoming
          ? { id: "today", label: t("coach.day.moveToday"), onSelect: () => move({ day: ctx.today }) }
          : { id: "later", label: t("coach.day.laterToday"), onSelect: () => move("later") },
        { id: "tomorrow", label: t("coach.day.tomorrow"), onSelect: () => move("tomorrow") },
        ...(upcoming ? [] : [{ id: "week", label: t("coach.day.nextWeek"), onSelect: () => move("week") }]),
        { id: "pick-day", label: t("coach.day.pickDay"), onSelect: () => { setValue(""); setMode("day"); } },
        "separator",
        ...(upcoming ? [] : [{ id: "remind", label: t("coach.day.remindMe"), entries: remindEntries, onSelect: () => {} } as WebMenuEntry]),
        { id: "edit", label: t("coach.day.edit"), onSelect: () => { setValue(row.title); setTime(row.dueAt === undefined ? "" : clockText(coachMinuteOfDay(row.dueAt, ctx.timeZone))); setMode("edit"); } },
        ask,
        ...goal,
        "separator",
        skip,
      ];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = value.trim();
    if (!text) return;
    if (mode === "edit") {
      const dueAt = isTask ? editedDueAt(time, { ...(row.dueAt === undefined ? {} : { dueAt: row.dueAt }), ...(row.plannedFor === undefined ? {} : { plannedFor: row.plannedFor }) }, ctx.timeZone) : undefined;
      const patch = { ...(text !== row.title ? { title: text } : {}), ...(dueAt !== undefined ? { dueAt } : {}) };
      if (Object.keys(patch).length > 0) void client.edit(row.id, patch).then((result) => report(result, t("coach.day.editFailed")));
    } else if (mode === "day") {
      move({ day: text });
    } else if (mode === "time") {
      const [date, clock] = text.split("T");
      const [h, m] = (clock ?? "").split(":").map(Number);
      if (date && Number.isFinite(h) && Number.isFinite(m)) remind(new Date(coachLocalEpoch(date, (h ?? 0) * 60 + (m ?? 0), ctx.timeZone)).toISOString());
    }
    setMode(null);
  };


  const form = <>
    {mode === "edit" && <form className="coach-day-inline coach-day-edit" onSubmit={submit} id={formId} aria-label={row.title}>
      <TextInput
        autoFocus
        aria-label={t("coach.day.edit")}
        type="text"
        maxLength={240}
        value={value}
        onChange={(event: { target: { value: string } }) => setValue(event.target.value)}
        onKeyDown={(event: { key: string }) => { if (event.key === "Escape") setMode(null); }}
      />
      <div className="coach-day-edit-line">
        {isTask && <label className="coach-day-timefield">
          <span>{t("coach.day.time")}</span>
          <TextInput
            type="time"
            aria-label={t("coach.day.time")}
            value={time}
            onChange={(event: { target: { value: string } }) => setTime(event.target.value)}
            onKeyDown={(event: { key: string }) => { if (event.key === "Escape") setMode(null); }}
          />
        </label>}
        <span className="coach-day-edit-acts">
          <Button type="submit" size="sm" variant="ghost" className="coach-day-act" disabled={!value.trim()}>{t("coach.day.save")}</Button>
          <Button type="button" size="sm" variant="ghost" className="coach-day-act coach-day-act--dim" onClick={() => setMode(null)}>{t("coach.day.cancel")}</Button>
        </span>
      </div>
    </form>}
    {(mode === "day" || mode === "time") && <form className="coach-day-inline" onSubmit={submit} id={formId} aria-label={row.title}>
      <TextInput
        autoFocus
        aria-label={mode === "day" ? t("coach.day.pickDay") : t("coach.day.remindPick")}
        type={mode === "day" ? "date" : "datetime-local"}
        {...(mode === "day" ? { min: ctx.today } : {})}
        maxLength={240}
        value={value}
        onChange={(event: { target: { value: string } }) => setValue(event.target.value)}
        onKeyDown={(event: { key: string }) => { if (event.key === "Escape") setMode(null); }}
      />
      <Button type="submit" size="sm" variant="ghost" className="coach-day-act" disabled={!value.trim()}>{t("coach.day.set")}</Button>
      <Button type="button" size="sm" variant="ghost" className="coach-day-act coach-day-act--dim" onClick={() => setMode(null)}>{t("coach.day.cancel")}</Button>
    </form>}
  </>;
  return { entries, form };
}

/** One line of the day thread: bead, title, meta, time. Events are text only. */
export function ThreadRow({ row, ctx, section, index }: { row: FeedRow; ctx: DayCtx; section: RowSection; index: number }) {
  const { Menu, IconButton } = ctx.ui;
  const [open, setOpen] = useState(false);
  const { entries, form } = useRowActions(row, ctx, section);

  if (row.kind === "event") {
    return <div className="coach-day-row" data-event data-key={row.key}>
      <span className="coach-day-mark" aria-hidden="true"><span className="coach-day-glyph"><CalendarGlyph size={14} /></span></span>
      <div className="coach-day-main" data-static role="text" aria-label={`${row.title}, ${row.time}, ${row.duration}`.replace(/, $/, "")}>
        <span className="coach-day-title">{row.title}{row.duration && <span className="coach-day-dur">{nb(row.duration)}</span>}</span>
      </div>
      <span className="coach-day-time">{nb(row.time)}</span>
    </div>;
  }

  const { ticks } = ctx;
  const interactive = !(row.done && !row.held);
  const sectionKey = section === "timed" || section === "anytime" ? section : null;

  const onBead = () => {
    if (row.held) ticks.undo(row.id);
    else if (row.done) ticks.reopen(row);
    else if (sectionKey) ticks.tick(row, sectionKey, index);
    else ticks.tick(row, row.startMs !== undefined ? "timed" : "anytime", index);
  };

  const label = rowLabel(row, t("coach.day.options"), t("coach.day.noTime"));
  const body = <>
    <span className="coach-day-title">{row.title}</span>
    <RowMeta row={row} />
  </>;

  return <div className="coach-day-row" data-focal={row.focal || undefined} data-done={row.done || undefined} data-untimed={row.time || row.dayLabel ? undefined : ""} data-key={row.key}>
    <button
      type="button"
      role="checkbox"
      aria-checked={row.done}
      aria-label={row.title}
      className="coach-day-mark"
      onClick={onBead}
    ><span className="coach-day-bead" data-focal={row.focal || undefined} data-done={row.done || undefined}>
      {row.done && <CheckGlyph size={12} strokeWidth={2.5} />}
    </span></button>
    {interactive
      ? <Menu label={row.title} title={row.title} entries={entries} align="start" phonePresentation="popover" open={open} onOpenChange={setOpen}>
          {(menu: WebMenuTriggerProps) => (
            <button
              {...menu}
              type="button"
              className="coach-day-main"
              aria-label={label}
            >{body}</button>
          )}
        </Menu>
      : <div className="coach-day-main" data-static>{body}</div>}
    {(row.time || row.dayLabel) && <span className="coach-day-time">
      {row.bell && <BellGlyph size={14} />}<span>{nb(row.time || row.dayLabel)}</span>
    </span>}
    {interactive && <IconButton
      icon={EllipsisGlyph}
      size="lg"
      variant="ghost"
      label={t("coach.day.moreOptions")}
      className="coach-day-more"
      tabIndex={-1}
      onClick={() => setOpen(true)}
    />}
    {form}
  </div>;
}
