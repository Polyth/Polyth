import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { StandingAct, StandingMishap } from "@polyth/standing-chat/widgets";
import type { CoachRoutineDto, CoachRoutinePatch } from "../api.ts";
import { formatClock, type CoachUi } from "../parts.tsx";
import { WEEK_ORDER, weekdayName } from "../pathModel.ts";
import { cadenceLabel } from "../planModel.ts";
import { lengthFromSteps } from "../practiceText.ts";
import { t } from "../strings.ts";
import { dayLetters } from "./when.ts";

type Cadence = CoachRoutineDto["cadence"];
/** `days` holds weekdays (0 = Sunday); `every` is a rhythm that knows none. */
interface Draft { title: string; days: readonly number[]; every: number | null; time: string; minutes: string }

const draftOf = ({ title, cadence, preferredMinuteOfDay, minutes }: CoachRoutineDto): Draft => {
  const every = cadence.kind === "interval" && cadence.everyDays > 1 ? cadence.everyDays : null;
  return { title, every, days: every ? [] : cadence.kind === "weekly" ? cadence.days : WEEK_ORDER, time: formatClock(preferredMinuteOfDay) ?? "", minutes: minutes === undefined ? "" : String(minutes) };
};
const cadenceOf = ({ days, every }: Draft): Cadence =>
  every ? { kind: "interval", everyDays: every } : days.length === 7 ? { kind: "daily" } : { kind: "weekly", days: [...days].sort((a, b) => a - b) };

/** Only what is different, so that nothing else is written over. */
export function practicePatchOf(draft: Draft, practice: CoachRoutineDto): CoachRoutinePatch {
  const before = draftOf(practice);
  const [hour, minute] = draft.time.split(":").map(Number) as [number, number];
  const cadence = cadenceOf(draft);
  return {
    ...(draft.title.trim() === before.title ? {} : { title: draft.title.trim() }),
    ...(JSON.stringify(cadence) === JSON.stringify(cadenceOf(before)) ? {} : { cadence }),
    ...(draft.time === before.time ? {} : { preferredMinuteOfDay: draft.time ? hour * 60 + minute : null }),
    ...(draft.minutes === before.minutes ? {} : { minutes: draft.minutes ? Number(draft.minutes) : null }),
  };
}

/** A practice in the person's own hands: its name, its days, its hour and its length. */
export function PracticeForm({ practice, ui, onSave, onClose }: {
  practice: CoachRoutineDto;
  ui: CoachUi;
  /** When it fails, what was written stays in the fields. */
  onSave(patch: CoachRoutinePatch): Promise<unknown>;
  onClose(): void;
}): ReactNode {
  const { TextInput, Textarea } = ui;
  const [draft, setDraft] = useState<Draft>(() => draftOf(practice));
  const [state, setState] = useState<"open" | "saving" | "failed">("open");
  const form = useRef<HTMLFormElement>(null);
  const id = useId();
  useEffect(() => {
    const field = form.current?.querySelector("textarea");
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
  }, []);

  const { days, every } = draft;
  const saving = state === "saving";
  const ready = !!draft.title.trim() && (!!every || !!days.length);
  const change = (next: Partial<Draft>): void => { setDraft({ ...draft, ...next }); setState("open"); };
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!ready || saving) return;
    const patch = practicePatchOf(draft, practice);
    if (!Object.keys(patch).length) { onClose(); return; }
    setState("saving");
    try { await onSave(patch); onClose(); } catch { setState("failed"); }
  };
  const interval = practice.cadence.kind === "interval" && practice.cadence.everyDays > 1 ? practice.cadence.everyDays : null;
  const letters = dayLetters();
  return (
    <form
      ref={form} className="coach-form coach-practice-form" aria-label={practice.title} onSubmit={(event) => void save(event)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
        // The browser first looks at the hour and the length, as it does for the button.
        if (event.key === "Enter" && event.target instanceof HTMLTextAreaElement) { event.preventDefault(); event.currentTarget.requestSubmit(); }
      }}
    >
      <label className="coach-form-field" htmlFor={`${id}-title`}>
        <span>{t("coach.path.practice.form.title")}</span>
        <Textarea id={`${id}-title`} autoGrow minRows={1} maxRows={4} maxLength={240} value={draft.title} readOnly={saving} onChange={(event) => change({ title: event.target.value })} />
      </label>
      <div className="coach-form-field">
        <span id={`${id}-days`}>{t("coach.path.practice.form.days")}</span>
        <div className="coach-weekdays" role="group" aria-labelledby={`${id}-days`}>
          {WEEK_ORDER.map((day, index) => (
            <button
              key={day} type="button" className="standing-reply" disabled={saving} aria-label={weekdayName(day)} aria-pressed={days.includes(day)}
              onClick={() => change({ every: null, days: days.includes(day) ? days.filter((one) => one !== day) : [...days, day] })}
            >{letters[index]}</button>
          ))}
          {interval && <button type="button" className="standing-reply" disabled={saving} aria-pressed={every === interval} onClick={() => change({ every: interval, days: [] })}>{cadenceLabel(practice.cadence)}</button>}
        </div>
        {!every && !days.length && <p className="standing-kicker" role="status">{t("coach.path.practice.form.noDay")}</p>}
      </div>
      <label className="coach-form-field" data-field="time" htmlFor={`${id}-time`}>
        <span>{t("coach.path.practice.form.time")}</span>
        <TextInput id={`${id}-time`} type="time" value={draft.time} readOnly={saving} onChange={(event) => change({ time: event.target.value })} />
      </label>
      {lengthFromSteps(practice) ? <p className="standing-kicker">{t("coach.path.practice.form.steps")}</p> : (
        <label className="coach-form-field" data-field="minutes" htmlFor={`${id}-minutes`}>
          <span>{t("coach.path.practice.form.minutes")}</span>
          <TextInput id={`${id}-minutes`} type="number" inputMode="numeric" min={1} max={600} value={draft.minutes} readOnly={saving} onChange={(event) => change({ minutes: event.target.value })} />
        </label>
      )}
      {state === "failed" && <StandingMishap>{t("coach.path.form.failed")}</StandingMishap>}
      <div className="standing-acts">
        <StandingAct type="submit" disabled={saving || !ready}>{t("coach.path.form.save")}</StandingAct>
        <StandingAct disabled={saving} onClick={onClose}>{t("coach.path.form.cancel")}</StandingAct>
      </div>
    </form>
  );
}
