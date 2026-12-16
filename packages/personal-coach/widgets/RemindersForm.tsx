// The reminder preferences as one list of quiet rows: the same component in the
// Reminders sheet and in the settings item. Every change saves at once; a
// failure puts the previous value back and says so in plain words.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { CoachApi, CoachReminderPatch, CoachReminderPrefsDto, CoachRemindersDto } from "./api.ts";
import type { CoachUi } from "./parts.tsx";
import { ChevronDownGlyph } from "./glyphs.tsx";
import { t } from "./strings.ts";

export const LEAD_CHOICES = [0, 5, 10, 15, 30, 60, 120] as const;
const DEFAULT_QUIET = { startMinute: 22 * 60, endMinute: 7 * 60 };
const DEFAULT_EVENING = 21 * 60;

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

  return { data, failed, problem, reload, saveSchedule, savePrefs };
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

interface RowProps {
  id: string;
  label: string;
  value: string;
  off: boolean;
  /** The switch is off: the row reads as remembered, not active. */
  dimmedBy?: string | undefined;
  children: React.ReactNode;
}

/** A label with its value at the trailing end; opens its choices in place. */
function Row({ id, label, value, off, dimmedBy, children }: RowProps) {
  const [open, setOpen] = useState(false);
  const body = `${id}-body`;
  return <div className="coach-rem-row" data-open={open || undefined} data-off={off || undefined}>
    <button
      type="button"
      className="coach-rem-head"
      aria-expanded={open}
      aria-controls={body}
      {...(dimmedBy ? { "aria-describedby": dimmedBy } : {})}
      onClick={() => setOpen((v) => !v)}
    >
      <span className="coach-rem-label">{label}</span>
      <span className="coach-rem-value">{value}</span>
      <ChevronDownGlyph size={16} className="coach-rem-chevron" />
    </button>
    {open && <div id={body} className="coach-rem-body" role="group" aria-label={label}>{children}</div>}
  </div>;
}

function Choice({ checked, onClick, children }: { checked: boolean; onClick(): void; children: React.ReactNode }) {
  return <button type="button" role="radio" aria-checked={checked} className="coach-rem-choice" onClick={onClick}>{children}</button>;
}

export function RemindersForm({ state, ui }: { state: RemindersState; ui: CoachUi }) {
  const { TextInput } = ui;
  const Switch = ui.Switch;
  const uid = useId();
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
  const settings = data.settings;
  const on = prefs.enabled;
  const offId = `${uid}-off`;
  const dim = on ? undefined : offId;
  const scheduled = data.available && settings;
  const evening = settings?.eveningWrapUp ?? { enabled: false, minuteOfDay: DEFAULT_EVENING };

  const timeInput = (label: string, minute: number, onMinute: (value: number) => void) => <label className="coach-rem-time">
    <span>{label}</span>
    <TextInput
      type="time"
      value={minuteText(minute)}
      onChange={(event) => { const value = minuteValue(event.target.value); if (value !== undefined) onMinute(value); }}
    />
  </label>;

  const timeRow = (
    key: string, label: string, enabled: boolean, minute: number,
    save: (enabled: boolean, minute: number) => void,
  ) => <Row id={`${uid}-${key}`} label={label} off={!on} dimmedBy={dim} value={enabled ? minuteLabel(minute) : t("coach.reminders.off")}>
    <div role="radiogroup" aria-label={label} className="coach-rem-choices">
      <Choice checked={!enabled} onClick={() => save(false, minute)}>{t("coach.reminders.off")}</Choice>
      <Choice checked={enabled} onClick={() => save(true, minute)}>{t("coach.reminders.on")}</Choice>
    </div>
    {timeInput(t("coach.reminders.timeOf", { name: label }), minute, (value) => save(true, value))}
  </Row>;

  return <div className="coach-rem" data-on={on}>
    <div className="coach-rem-master">
      <div className="coach-rem-master-text">
        <span id={`${uid}-master`} className="coach-rem-title">{t("coach.reminders.master")}</span>
        <span className="coach-rem-hint" id={offId}>{on ? t("coach.reminders.masterOn") : t("coach.reminders.masterOff")}</span>
      </div>
      {Switch && <Switch checked={on} labelledBy={`${uid}-master`} onChange={(enabled: boolean) => state.savePrefs({ enabled })} />}
    </div>

    {scheduled
      ? <>
          {timeRow("morning", t("coach.reminders.morning"), settings.dailyCheckIn.enabled, settings.dailyCheckIn.minuteOfDay,
            (enabled, minute) => state.saveSchedule({ dailyCheckIn: enabled, dailyMinuteOfDay: minute }))}
        </>
      : null}

    <Row id={`${uid}-lead`} label={t("coach.reminders.lead")} off={!on} dimmedBy={dim} value={leadLabel(prefs.taskLeadMinutes)}>
      <div role="radiogroup" aria-label={t("coach.reminders.lead")} className="coach-rem-choices">
        {[null, ...LEAD_CHOICES].map((minutes) => (
          <Choice key={minutes ?? "off"} checked={prefs.taskLeadMinutes === minutes} onClick={() => state.savePrefs({ taskLeadMinutes: minutes })}>
            {leadLabel(minutes)}
          </Choice>
        ))}
      </div>
    </Row>

    {scheduled
      ? <>
          {timeRow("evening", t("coach.reminders.evening"), evening.enabled, evening.minuteOfDay,
            (enabled, minute) => state.saveSchedule({ eveningWrapUp: enabled, eveningMinuteOfDay: minute }))}
          <Row
            id={`${uid}-weekly`} label={t("coach.reminders.weekly")} off={!on} dimmedBy={dim}
            value={settings.weeklyReview.enabled ? `${dayName(settings.weeklyReview.day)} ${minuteLabel(settings.weeklyReview.minuteOfDay)}` : t("coach.reminders.off")}
          >
            <div role="radiogroup" aria-label={t("coach.reminders.weekly")} className="coach-rem-choices">
              <Choice checked={!settings.weeklyReview.enabled} onClick={() => state.saveSchedule({ weeklyReview: false })}>{t("coach.reminders.off")}</Choice>
              {DAYS.map(([day]) => (
                <Choice
                  key={day}
                  checked={settings.weeklyReview.enabled && settings.weeklyReview.day === day}
                  onClick={() => state.saveSchedule({ weeklyReview: true, weeklyDay: day })}
                >{dayName(day)}</Choice>
              ))}
            </div>
            {timeInput(t("coach.reminders.timeOf", { name: t("coach.reminders.weekly") }), settings.weeklyReview.minuteOfDay,
              (value) => state.saveSchedule({ weeklyReview: true, weeklyMinuteOfDay: value }))}
          </Row>
        </>
      : <p className="coach-rem-line">{t("coach.reminders.scheduleMissing")}</p>}

    <Row
      id={`${uid}-quiet`} label={t("coach.reminders.quiet")} off={!on} dimmedBy={dim}
      value={prefs.quietHours ? `${minuteLabel(prefs.quietHours.startMinute)} – ${minuteLabel(prefs.quietHours.endMinute)}` : t("coach.reminders.off")}
    >
      <div role="radiogroup" aria-label={t("coach.reminders.quiet")} className="coach-rem-choices">
        <Choice checked={!prefs.quietHours} onClick={() => state.savePrefs({ quietHours: null })}>{t("coach.reminders.off")}</Choice>
        <Choice checked={!!prefs.quietHours} onClick={() => state.savePrefs({ quietHours: prefs.quietHours ?? DEFAULT_QUIET })}>{t("coach.reminders.between")}</Choice>
      </div>
      {prefs.quietHours && <>
        {timeInput(t("coach.reminders.from"), prefs.quietHours.startMinute, (value) => {
          if (value !== prefs.quietHours!.endMinute) state.savePrefs({ quietHours: { ...prefs.quietHours!, startMinute: value } });
        })}
        {timeInput(t("coach.reminders.until"), prefs.quietHours.endMinute, (value) => {
          if (value !== prefs.quietHours!.startMinute) state.savePrefs({ quietHours: { ...prefs.quietHours!, endMinute: value } });
        })}
      </>}
    </Row>

    <p className="coach-rem-note">{t("coach.reminders.note")}</p>
    {state.problem && <p className="coach-rem-line" role="alert">{state.problem}</p>}
  </div>;
}
