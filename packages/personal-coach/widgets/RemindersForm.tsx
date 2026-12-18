// The reminder preferences as one list of quiet rows: the same component in the
// Reminders sheet and in the settings item. Every change saves at once; a
// failure puts the previous value back and says so in plain words.
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { CoachApi, CoachReminderPatch, CoachReminderPrefsDto, CoachRemindersDto } from "./api.ts";
import type { CoachUi } from "./parts.tsx";
import { BellGlyph, BellOffGlyph, CalendarGlyph, CircleCheckGlyph, MoonGlyph, PracticeGlyph, SunriseGlyph } from "./glyphs.tsx";
import { t, tn } from "./strings.ts";

export const LEAD_CHOICES = [0, 5, 10, 15, 30, 60, 120] as const;
const DEFAULT_QUIET = { startMinute: 22 * 60, endMinute: 7 * 60 };
const DEFAULT_MORNING = 8 * 60;
const DEFAULT_EVENING = 21 * 60;
const DEFAULT_WEEKLY = 18 * 60;

const DEFAULT_PREFS: CoachReminderPrefsDto = { enabled: true, taskLeadMinutes: null, quietHours: null };
export const prefsOf = (data: CoachRemindersDto | null): CoachReminderPrefsDto => data?.prefs ?? DEFAULT_PREFS;

const visible = (): boolean => typeof document === "undefined" || document.visibilityState !== "hidden";

export interface RemindersState {
  data: CoachRemindersDto | null;
  /** The last load failed and nothing is shown yet. */
  failed: boolean;
  /** Plain-words message of the last failed save; cleared by the next change. */
  problem: string;
  reload(): void;
  saveSchedule(patch: Partial<CoachReminderPatch>): void;
  savePrefs(patch: Partial<CoachReminderPrefsDto>): void;
  /** The coach's rhythm (Active / Moderate / Off), saved through the profile. */
  saveRhythm(rhythm: "active" | "moderate" | "off"): void;
}

/** One GET /reminders on mount and on return to the window; saves are optimistic with rollback. */
export function useReminders(api: CoachApi, friendlyError: (action: string, cause: unknown) => string, enabled = true): RemindersState {
  const [data, setData] = useState<CoachRemindersDto | null>(null);
  const [failed, setFailed] = useState(false);
  const [problem, setProblem] = useState("");
  const flight = useRef(false);
  const alive = useRef(true);
  const current = useRef<CoachRemindersDto | null>(null);
  current.current = data;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const reload = useCallback(() => {
    if (!enabled || flight.current) return;
    flight.current = true;
    api.reminders()
      .then((next) => { if (alive.current) { setData(next); setFailed(false); } })
      .catch(() => { if (alive.current && !current.current) setFailed(true); })
      .finally(() => { flight.current = false; });
  }, [api, enabled]);
  useEffect(() => { reload(); }, [reload]);
  useEffect(() => {
    const on = () => { if (visible()) reload(); };
    window.addEventListener("focus", on);
    document.addEventListener("visibilitychange", on);
    return () => { window.removeEventListener("focus", on); document.removeEventListener("visibilitychange", on); };
  }, [reload]);

  const commit = (optimistic: CoachRemindersDto, send: () => Promise<CoachRemindersDto>) => {
    const before = current.current;
    setProblem("");
    setData(optimistic);
    current.current = optimistic;
    send().then((next) => { if (alive.current) setData(next); }).catch((cause) => {
      if (!alive.current) return;
      setData(before);
      setProblem(friendlyError(t("coach.reminders.saveFailed"), cause));
    });
  };

  const saveSchedule = (patch: Partial<CoachReminderPatch>) => {
    const now = current.current;
    const settings = now?.settings;
    if (!now || !settings) return;
    const body: CoachReminderPatch = {
      dailyCheckIn: settings.dailyCheckIn.enabled,
      dailyMinuteOfDay: settings.dailyCheckIn.minuteOfDay,
      weeklyReview: settings.weeklyReview.enabled,
      weeklyDay: settings.weeklyReview.day,
      weeklyMinuteOfDay: settings.weeklyReview.minuteOfDay,
      ...patch,
    };
    const evening = settings.eveningWrapUp ?? { enabled: false, minuteOfDay: DEFAULT_EVENING };
    const next: CoachRemindersDto = {
      ...now,
      settings: {
        ...settings,
        dailyCheckIn: { enabled: body.dailyCheckIn, minuteOfDay: body.dailyMinuteOfDay },
        weeklyReview: { enabled: body.weeklyReview, day: body.weeklyDay, minuteOfDay: body.weeklyMinuteOfDay },
        eveningWrapUp: { enabled: body.eveningWrapUp ?? evening.enabled, minuteOfDay: body.eveningMinuteOfDay ?? evening.minuteOfDay },
      },
    };
    // The evening fields go only when they are what changed.
    commit(next, () => api.updateReminders(body));
  };

  const savePrefs = (patch: Partial<CoachReminderPrefsDto>) => {
    const now = current.current;
    if (!now) return;
    commit({ ...now, prefs: { ...prefsOf(now), ...patch } }, () => api.updateReminderPrefs(patch));
  };

  const saveRhythm = (rhythm: "active" | "moderate" | "off") => {
    const now = current.current;
    if (!now) return;
    const before = now;
    setProblem("");
    setData({ ...now, rhythm });
    current.current = { ...now, rhythm };
    api.updateSettings({ rhythm }).catch((cause) => {
      if (!alive.current) return;
      setData(before);
      setProblem(friendlyError(t("coach.reminders.saveFailed"), cause));
    });
  };

  return { data, failed, problem, reload, saveSchedule, savePrefs, saveRhythm };
}

const clampMinute = (value: number): number => Math.max(0, Math.min(1439, Math.trunc(value)));

/** A clock time in the person's locale from a minute of the day. */
export function minuteLabel(minute: number): string {
  const m = clampMinute(minute);
  try {
    return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZone: "UTC" })
      .format(new Date(Date.UTC(2000, 0, 1, Math.floor(m / 60), m % 60)));
  } catch {
    return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  }
}

const minuteText = (minute: number): string => {
  const m = clampMinute(minute);
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

const minuteValue = (value: string): number | undefined => {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour > 23 || minute > 59 ? undefined : hour * 60 + minute;
};

/** The short form of a lead: a trailing value and a chip. */
export function leadShort(minutes: number | null): string {
  if (minutes === null) return t("coach.reminders.off");
  if (minutes === 0) return t("coach.day.remindAtTime");
  if (minutes % 60 === 0) return t("coach.reminders.shortHours", { count: minutes / 60 });
  return t("coach.reminders.shortMinutes", { count: minutes });
}

export function leadLabel(minutes: number | null): string {
  if (minutes === null) return t("coach.reminders.off");
  if (minutes === 0) return t("coach.day.remindAtTime");
  if (minutes === 60) return t("coach.reminders.hourBefore");
  if (minutes % 60 === 0) return t("coach.reminders.hoursBefore", { count: minutes / 60 });
  return t("coach.reminders.minutesBefore", { count: minutes });
}

const DAYS: Array<[number, "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "sunday"]> = [
  [1, "monday"], [2, "tuesday"], [3, "wednesday"], [4, "thursday"], [5, "friday"], [6, "saturday"], [0, "sunday"],
];
const dayName = (day: number): string => t(`coach.settings.day.${DAYS.find(([value]) => value === day)?.[1] ?? "sunday"}`);
/** A short weekday in the interface language (the host sets `<html lang>`); the full name when Intl cannot. */
export function dayShort(day: number): string {
  const lang = typeof document === "undefined" ? "" : document.documentElement.lang;
  if (!lang) return dayName(day);
  try {
    // 2000-01-02 was a Sunday (day 0).
    return new Intl.DateTimeFormat(lang, { weekday: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2000, 0, 2 + day)));
  } catch { return dayName(day); }
}

/** The body of a task notice, as `taskNoticeBody` in `src/taskReminders.ts` builds it. */
export const taskPreviewBody = (projectName: string | undefined): string => {
  const name = projectName?.trim();
  return !name || name.toLowerCase() === "coach" ? "Coach" : `Coach · ${name}`;
};
/** The body of a practice notice: the parts and order of `practiceNoticeText` (`src/practiceNotices.ts`). */
export const practicePreviewBody = (clock: string, minutes: number, step: string): string => [clock, `${minutes}′`, step].join(" · ");

const lastSeen = (store: { current: Record<string, number | { startMinute: number; endMinute: number } | undefined> }, key: string, value: number | { startMinute: number; endMinute: number } | null | undefined) => {
  if (value !== null && value !== undefined) store.current[key] = value;
};

interface RowProps {
  id: string;
  icon: ReactNode;
  label: string;
  desc: string;
  value: string;
  /** This row's own switch is off. */
  rowOff: boolean;
  /** The master switch is off: the row reads as remembered, not active. */
  dimmedBy?: string | undefined;
  Switch: CoachUi["Switch"];
  onToggle(next: boolean): void;
  children: ReactNode;
}

/** [icon] [title + one line] [value] [switch]; the first three are one button that opens the row's controls in place. */
function Row({ id, icon, label, desc, value, rowOff, dimmedBy, Switch, onToggle, children }: RowProps) {
  const [open, setOpen] = useState(false);
  const body = `${id}-body`;
  const labelId = `${id}-label`;
  return <div className="coach-rem-row" data-open={open || undefined} data-off={dimmedBy ? true : undefined} data-row-off={rowOff || undefined}>
    <div className="coach-rem-top">
      <button
        type="button"
        className="coach-rem-head"
        aria-expanded={open}
        aria-controls={body}
        {...(dimmedBy ? { "aria-describedby": dimmedBy } : {})}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="coach-rem-tile" aria-hidden="true">{icon}</span>
        <span className="coach-rem-text">
          <span className="coach-rem-label" id={labelId}>{label}</span>
          <span className="coach-rem-desc">{desc}</span>
        </span>
        <span className="coach-rem-value">{value}</span>
      </button>
      {Switch && <Switch checked={!rowOff} labelledBy={labelId} onChange={onToggle} />}
    </div>
    {open && <div id={body} className="coach-rem-body" role="group" aria-label={label}>{children}</div>}
  </div>;
}

/** One line of chips: it scrolls sideways, opens with its checked chip in view, and fades at the end(s) that hide more. */
function ChipLine({ label, children }: { label: string; children: ReactNode }) {
  const line = useRef<HTMLDivElement | null>(null);
  const [fade, setFade] = useState<{ start: boolean; end: boolean }>({ start: false, end: false });
  const measure = useCallback(() => {
    const el = line.current;
    if (!el) return;
    const start = el.scrollLeft > 1;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setFade((now) => (now.start === start && now.end === end ? now : { start, end }));
  }, []);
  useEffect(() => {
    const el = line.current;
    if (!el) return;
    // `scrollLeft` of the line only: scrollIntoView would move the sheet and the page too.
    const checked = el.querySelector<HTMLElement>('[aria-checked="true"]');
    if (checked) {
      const pad = 8;
      if (checked.offsetLeft + checked.offsetWidth > el.scrollLeft + el.clientWidth) el.scrollLeft = checked.offsetLeft + checked.offsetWidth - el.clientWidth + pad;
      else if (checked.offsetLeft < el.scrollLeft) el.scrollLeft = Math.max(0, checked.offsetLeft - pad);
    }
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(el);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [measure]);
  return <div
    ref={line} role="radiogroup" aria-label={label} className="coach-rem-chips" onScroll={measure}
    {...(fade.start ? { "data-fade-start": "" } : {})} {...(fade.end ? { "data-fade-end": "" } : {})}
  >{children}</div>;
}

function Choice({ checked, onClick, children }: { checked: boolean; onClick(): void; children: ReactNode }) {
  return <button type="button" role="radio" aria-checked={checked} className="coach-rem-choice" onClick={onClick}>{children}</button>;
}

/** The description lines of a rhythm, in the words of the Coach rhythm copy. */
export function rhythmLines(rhythm: "active" | "moderate" | "off"): Array<{ key: "coach.rhythm.lead" | "coach.rhythm.leadOff" | "coach.rhythm.skip" | "coach.rhythm.notTwice" | "coach.rhythm.silent"; days?: number }> {
  if (rhythm === "active") return [{ key: "coach.rhythm.lead" }, { key: "coach.rhythm.skip" }, { key: "coach.rhythm.notTwice" }];
  if (rhythm === "moderate") return [{ key: "coach.rhythm.leadOff" }, { key: "coach.rhythm.notTwice" }];
  return [{ key: "coach.rhythm.leadOff" }, { key: "coach.rhythm.silent" }];
}

/** The silence line of a rhythm (none for Off). */
export const rhythmSilenceDays = (rhythm: "active" | "moderate" | "off"): number | undefined =>
  rhythm === "active" ? 3 : rhythm === "moderate" ? 7 : undefined;

/** Every line a rhythm shows, as text. */
export function rhythmTexts(rhythm: "active" | "moderate" | "off"): string[] {
  const lines = rhythmLines(rhythm).map((line) => t(line.key));
  const days = rhythmSilenceDays(rhythm);
  if (days !== undefined) lines.push(tn("coach.rhythm.silence", days, { count: days }));
  return lines;
}

/** «Ритм коуча»: three choices and what the chosen one does. */
function RhythmRow({ state }: { state: RemindersState }) {
  const rhythm = state.data?.rhythm ?? "active";
  const choices: Array<["active" | "moderate" | "off", string]> = [
    ["active", t("coach.rhythm.active")], ["moderate", t("coach.rhythm.moderate")], ["off", t("coach.rhythm.off")],
  ];
  return <div className="coach-rem-group coach-rem-rhythm">
    <span className="coach-rem-group-label">{t("coach.rhythm.label")}</span>
    <div className="coach-rem-segment" role="group" aria-label={t("coach.rhythm.label")}>
      {choices.map(([value, label]) => (
        <button
          key={value} type="button" aria-pressed={rhythm === value}
          onClick={() => { if (rhythm !== value) state.saveRhythm(value); }}
        >{label}</button>
      ))}
    </div>
    <ul className="coach-rem-rhythm-lines">{rhythmTexts(rhythm).map((line) => <li key={line}>{line}</li>)}</ul>
  </div>;
}

/** A phone-notification look-alike with the text the server really sends. */
function Preview({ title, body }: { title: string; body: string }) {
  return <div className="coach-rem-preview">
    <span className="coach-rem-preview-caption">{t("coach.reminders.previewCaption")}</span>
    <div className="coach-rem-notice">
      <span className="coach-rem-notice-app"><span className="coach-rem-notice-mark" aria-hidden="true"><BellGlyph size={11} /></span>Coach</span>
      <span className="coach-rem-notice-title">{title}</span>
      <span className="coach-rem-notice-body">{body}</span>
    </div>
  </div>;
}

export function RemindersForm({ state, ui, projectName }: { state: RemindersState; ui: CoachUi; projectName?: string | undefined }) {
  const { TextInput } = ui;
  const Switch = ui.Switch;
  const uid = useId();
  const remembered = useRef<Record<string, number | { startMinute: number; endMinute: number } | undefined>>({});
  const { data } = state;
  if (!data) {
    return <div className="coach-rem">
      {state.failed
        ? <p className="coach-rem-line" role="alert">
            {t("coach.reminders.loadFailed")}{" "}
            <button type="button" className="coach-day-inlinebtn" onClick={state.reload}>{t("coach.workspace.retry")}</button>
          </p>
        : <p className="coach-rem-line" role="status">{t("coach.settings.loading")}</p>}
    </div>;
  }
  const prefs = prefsOf(data);
  const practiceLead = prefs.practiceLeadMinutes ?? null;
  const settings = data.settings;
  const on = prefs.enabled;
  const offId = `${uid}-off`;
  const dim = on ? undefined : offId;
  const morning = settings?.dailyCheckIn ?? { enabled: false, minuteOfDay: DEFAULT_MORNING };
  const evening = settings?.eveningWrapUp ?? { enabled: false, minuteOfDay: DEFAULT_EVENING };
  const weekly = settings?.weeklyReview ?? { enabled: false, day: 0, minuteOfDay: DEFAULT_WEEKLY };
  lastSeen(remembered, "task", prefs.taskLeadMinutes);
  lastSeen(remembered, "practice", practiceLead);
  lastSeen(remembered, "quiet", prefs.quietHours);

  const timeInput = (label: string, aria: string, minute: number, onMinute: (value: number) => void) => <label className="coach-rem-time">
    <span>{label}</span>
    <TextInput
      type="time"
      aria-label={aria}
      value={minuteText(minute)}
      onChange={(event) => { const value = minuteValue(event.target.value); if (value !== undefined) onMinute(value); }}
    />
  </label>;

  const leadRow = (
    key: "task" | "practice", icon: ReactNode, label: string, desc: string, lead: number | null, choices: readonly number[],
    save: (minutes: number | null) => void, preview: ReactNode,
  ) => <Row
    id={`${uid}-${key}`} icon={icon} label={label} desc={desc} rowOff={lead === null} dimmedBy={dim} Switch={Switch}
    value={leadShort(lead)}
    onToggle={(next) => save(next ? (remembered.current[key] as number | undefined) ?? 10 : null)}
  >
    <ChipLine label={label}>
      {choices.map((minutes) => (
        <Choice key={minutes} checked={lead === minutes} onClick={() => save(minutes)}>{leadShort(minutes)}</Choice>
      ))}
    </ChipLine>
    {preview}
  </Row>;

  // The text the server sends for each moment (`moments.ts`), with sample items.
  const sampleDone = t("coach.moment.evening.done", { list: t("coach.reminders.samplePractice") });
  const sampleLeft = t("coach.moment.evening.left", { list: t("coach.reminders.sampleTask") });
  const previews = {
    morning: <Preview title={t("coach.moment.morning.title")} body={t("coach.moment.morning.body")} />,
    evening: <Preview title={t("coach.moment.evening.title")} body={`${sampleDone} ${sampleLeft} ${t("coach.moment.evening.offer")}`} />,
    weekly: <Preview title={t("coach.moment.weekly.title")} body={t("coach.moment.weekly.body")} />,
  };

  const timeRow = (
    key: string, icon: ReactNode, label: string, desc: string, enabled: boolean, minute: number,
    save: (enabled: boolean, minute: number) => void, preview: ReactNode,
  ) => <Row
    id={`${uid}-${key}`} icon={icon} label={label} desc={desc} rowOff={!enabled} dimmedBy={dim} Switch={Switch}
    value={enabled ? minuteLabel(minute) : t("coach.reminders.off")}
    onToggle={(next) => save(next, minute)}
  >
    {timeInput(t("coach.reminders.at"), t("coach.reminders.timeOf", { name: label }), minute, (value) => save(enabled, value))}
    {preview}
  </Row>;

  return <div className="coach-rem" data-on={on}>
    <p className="coach-rem-intro">{t("coach.reminders.intro")}</p>
    <div className="coach-rem-master">
      <span className="coach-rem-tile" data-tone="accent" aria-hidden="true"><BellGlyph size={18} /></span>
      <div className="coach-rem-master-text">
        <span id={`${uid}-master`} className="coach-rem-title">{t("coach.reminders.master")}</span>
        <span className="coach-rem-hint" id={offId}>{on ? t("coach.reminders.masterOn") : t("coach.reminders.masterOff")}</span>
      </div>
      {Switch && <Switch checked={on} labelledBy={`${uid}-master`} onChange={(enabled: boolean) => state.savePrefs({ enabled })} />}
    </div>

    <div className="coach-rem-group">
      <h3 className="coach-rem-group-label">{t("coach.reminders.groupNotices")}</h3>
      {leadRow("task", <CircleCheckGlyph size={18} />, t("coach.reminders.lead"), t("coach.reminders.leadDesc"), prefs.taskLeadMinutes, LEAD_CHOICES,
        (minutes) => state.savePrefs({ taskLeadMinutes: minutes }),
        <Preview title={t("coach.reminders.sampleTask")} body={taskPreviewBody(projectName)} />)}
      {leadRow("practice", <PracticeGlyph size={18} />, t("coach.reminders.practiceLead"), t("coach.reminders.practiceLeadDesc"), practiceLead,
        LEAD_CHOICES.filter((minutes) => minutes <= 60), (minutes) => state.savePrefs({ practiceLeadMinutes: minutes }),
        <Preview title={t("coach.reminders.samplePractice")} body={practicePreviewBody("07:30", 10, t("coach.reminders.sampleStep"))} />)}
    </div>

    <div className="coach-rem-group">
      <h3 className="coach-rem-group-label">{t("coach.reminders.groupMoments")}</h3>
      <p className="coach-rem-group-hint">{t("coach.reminders.groupMomentsHint")}</p>
      <>
        {timeRow("morning", <SunriseGlyph size={18} />, t("coach.reminders.morning"), t("coach.reminders.morningDesc"),
          morning.enabled, morning.minuteOfDay,
          (enabled, minute) => state.saveSchedule({ dailyCheckIn: enabled, dailyMinuteOfDay: minute }), previews.morning)}
        {timeRow("evening", <MoonGlyph size={18} />, t("coach.reminders.evening"), t("coach.reminders.eveningDesc"),
          evening.enabled, evening.minuteOfDay,
          (enabled, minute) => state.saveSchedule({ eveningWrapUp: enabled, eveningMinuteOfDay: minute }), previews.evening)}
        <Row
          id={`${uid}-weekly`} icon={<CalendarGlyph size={18} />} label={t("coach.reminders.weekly")} desc={t("coach.reminders.weeklyDesc")}
          rowOff={!weekly.enabled} dimmedBy={dim} Switch={Switch}
          value={weekly.enabled ? `${dayShort(weekly.day)} ${minuteLabel(weekly.minuteOfDay)}` : t("coach.reminders.off")}
          onToggle={(next) => state.saveSchedule({ weeklyReview: next })}
        >
          <ChipLine label={t("coach.reminders.weekly")}>
            {DAYS.map(([day]) => (
              <Choice key={day} checked={weekly.day === day} onClick={() => state.saveSchedule({ weeklyDay: day })}>{dayShort(day)}</Choice>
            ))}
          </ChipLine>
          {timeInput(t("coach.reminders.at"), t("coach.reminders.timeOf", { name: t("coach.reminders.weekly") }), weekly.minuteOfDay,
            (value) => state.saveSchedule({ weeklyMinuteOfDay: value }))}
          {previews.weekly}
        </Row>
      </>
    </div>

    <div className="coach-rem-group">
      <Row
        id={`${uid}-quiet`} icon={<BellOffGlyph size={18} />} label={t("coach.reminders.quiet")} desc={t("coach.reminders.quietDesc")}
        rowOff={!prefs.quietHours} dimmedBy={dim} Switch={Switch}
        value={prefs.quietHours ? `${minuteLabel(prefs.quietHours.startMinute)} – ${minuteLabel(prefs.quietHours.endMinute)}` : t("coach.reminders.off")}
        onToggle={(next) => state.savePrefs({ quietHours: next ? (remembered.current.quiet as { startMinute: number; endMinute: number } | undefined) ?? DEFAULT_QUIET : null })}
      >
        {(() => {
          const quiet = prefs.quietHours ?? (remembered.current.quiet as { startMinute: number; endMinute: number } | undefined) ?? DEFAULT_QUIET;
          return <div className="coach-rem-pair">
            {timeInput(t("coach.reminders.from"), t("coach.reminders.from"), quiet.startMinute, (value) => {
              if (value !== quiet.endMinute) state.savePrefs({ quietHours: { ...quiet, startMinute: value } });
            })}
            {timeInput(t("coach.reminders.until"), t("coach.reminders.until"), quiet.endMinute, (value) => {
              if (value !== quiet.startMinute) state.savePrefs({ quietHours: { ...quiet, endMinute: value } });
            })}
          </div>;
        })()}
      </Row>
    </div>

    <RhythmRow state={state} />

    <p className="coach-rem-note">{t("coach.reminders.note")}</p>
    {state.problem && <p className="coach-rem-line" role="alert">{state.problem}</p>}
  </div>;
}
