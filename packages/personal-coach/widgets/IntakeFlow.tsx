import { useEffect, useId, useRef, useState } from "react";
import type { CoachIntakeArea, CoachIntakeDto, CoachIntakeObstacle } from "./api.ts";
import { BookOpenGlyph, BriefcaseGlyph, DumbbellGlyph, HeartPulseGlyph, MusicGlyph, RepeatGlyph } from "./glyphs.tsx";
import { localTimeZone } from "./CoachSetup.tsx";
import type { CoachUiProps } from "./parts.tsx";
import { useCoach } from "./store.ts";
import { t } from "./strings.ts";

const STAGES = 5;
const MINUTES = [10, 20, 30, 45, 60] as const;
const TIMES = ["morning", "midday", "evening"] as const;
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
const OBSTACLES = ["time", "forget", "tired", "bored", "pain", "unsure", "none"] as const;
const AREAS = [
  ["health", HeartPulseGlyph], ["fitness", DumbbellGlyph], ["learning", BookOpenGlyph],
  ["career", BriefcaseGlyph], ["interest", MusicGlyph], ["habit", RepeatGlyph],
] as const;
/** Pain or injury only makes sense for the body (or when no area was picked). */
const bodyArea = (area: CoachIntakeArea | null | undefined): boolean => !area || area === "health" || area === "fitness";
const STYLES = ["supportive", "balanced", "direct"] as const;

/** `PUT /intake` merges; the server owns these two. */
const answers = (intake: CoachIntakeDto): CoachIntakeDto => {
  const { completedAt: _c, updatedAt: _u, ...rest } = intake;
  return rest;
};

function Chip({ on, onClick, children }: { on: boolean; onClick(): void; children: string }) {
  return <button type="button" className="coach-intake-chip" aria-pressed={on} onClick={onClick}>{children}</button>;
}

/** The five questions that precede a plan. Answers are saved on every Next, so a reload resumes. */
export default function IntakeFlow({ api, client, ui, friendlyError, onManual }: CoachUiProps & { onManual(): void }) {
  const { Button, Textarea } = ui;
  const { home } = useCoach(client);
  const [draft, setDraft] = useState<CoachIntakeDto | null>(null);
  const [stage, setStage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const live = useRef(true);
  const id = useId();
  useEffect(() => {
    live.current = true;
    void api.intake().then((stored) => {
      if (!live.current) return;
      setDraft(stored ?? {});
      setStage(Math.min(STAGES, Math.max(1, stored?.stage ?? 1)));
    }).catch(() => { if (live.current) setDraft({}); });
    return () => { live.current = false; };
  }, [api]);
  if (!draft) return <div className="coach-intake" aria-busy="true"><p className="coach-intake-line" role="status">{t("coach.day.loading")}</p></div>;

  const patch = (value: Partial<CoachIntakeDto>) => setDraft((current) => ({ ...current, ...value }));
  const style = draft.style ?? home?.profile.tone ?? "balanced";
  const toggle = <T,>(list: readonly T[] | undefined, value: T): T[] => {
    const current = list ?? [];
    return current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
  };
  const canNext = stage === 1 ? (draft.goal ?? "").trim().length > 0 : true;

  const save = async (next: CoachIntakeDto): Promise<boolean> => {
    try { setDraft(await api.saveIntake(answers(next))); return true; }
    catch (cause) { setError(friendlyError(t("coach.intake.saveFailed"), cause)); return false; }
  };
  const next = async () => {
    if (busy || !canNext) return;
    setBusy(true); setError("");
    try {
      if (stage < STAGES) {
        if (await save({ ...draft, stage: (stage + 1) as CoachIntakeDto["stage"] })) setStage(stage + 1);
        return;
      }
      if (!(await save({ ...draft, style, stage: 5 }))) return;
      try {
        await api.buildPlan({ timeZone: localTimeZone(), displayText: t("coach.intake.build") });
      } catch (cause) { setError(friendlyError(t("coach.intake.buildFailed"), cause)); return; }
      await client.refresh();
    } finally { if (live.current) setBusy(false); }
  };
  const back = () => { if (!busy && stage > 1) { setStage(stage - 1); setError(""); } };
  const title = stage === 2
    ? t("coach.intake.start.title", { examples: t(`coach.intake.startExamples.${draft.area ?? "generic"}`) })
    : t(({ 1: "coach.intake.goal.title", 3: "coach.intake.week.title", 4: "coach.intake.obstacles.title", 5: "coach.intake.style.title" } as const)[stage as 1]);

  return <form className="coach-intake" onSubmit={(event) => { event.preventDefault(); void next(); }}>
    <div
      className="coach-intake-progress" role="progressbar" aria-label={t("coach.intake.aria")}
      aria-valuemin={1} aria-valuemax={STAGES} aria-valuenow={stage}
      aria-valuetext={t("coach.intake.progress", { n: stage, total: STAGES })}
    >
      {Array.from({ length: STAGES }, (_, index) => (
        <span key={index} data-state={index + 1 < stage ? "done" : index + 1 === stage ? "current" : "todo"} />
      ))}
    </div>
    <h2 className="coach-intake-title" id={`${id}-title`}>{title}</h2>

    {stage === 1 && <>
      <p className="coach-intake-line">{t("coach.intake.goal.sub")}</p>
      <div className="coach-intake-areas" role="radiogroup" aria-labelledby={`${id}-title`}>
        {AREAS.map(([key, Glyph], index) => {
          const picked = draft.area === key;
          const focusable = picked || (!draft.area && index === 0);
          return <button
            key={key} type="button" role="radio" aria-checked={picked} tabIndex={focusable ? 0 : -1}
            className="coach-intake-area" data-area={key} disabled={busy}
            onClick={() => patch({ area: key })}
            onKeyDown={(event) => {
              const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
              if (!step) return;
              event.preventDefault();
              const target = AREAS[(index + step + AREAS.length) % AREAS.length]![0];
              patch({ area: target });
              (event.currentTarget.parentElement?.querySelector<HTMLElement>(`[data-area="${target}"]`))?.focus();
            }}
          >
            <span className="coach-intake-area-icon"><Glyph size={20} /></span>
            <strong>{t(`coach.intake.area.${key}`)}</strong>
            <span className="coach-intake-area-hint">{t(`coach.intake.area.${key}.hint`)}</span>
          </button>;
        })}
      </div>
      {draft.area && <div className="coach-intake-examples">
        <h3 className="coach-intake-sub">{t("coach.intake.example")}</h3>
        <div className="coach-intake-chips">
          {([1, 2, 3] as const).map((n) => {
            const label = t(`coach.intake.example.${draft.area!}.${n}`);
            return <Chip key={n} on={draft.goal === label} onClick={() => patch({ goal: label })}>{label}</Chip>;
          })}
        </div>
      </div>}
      <Textarea
        aria-label={t("coach.intake.goal.title")} rows={3} maxLength={500} value={draft.goal ?? ""} disabled={busy}
        placeholder={draft.area ? t(`coach.intake.example.${draft.area}.1`) : t("coach.intake.goal.placeholder")}
        onChange={(event: { target: { value: string } }) => patch({ goal: event.target.value })}
      />
    </>}

    {stage === 2 && <>
      <Textarea
        aria-labelledby={`${id}-title`} rows={3} maxLength={500} value={draft.startingPoint ?? ""} disabled={busy}
        onChange={(event: { target: { value: string } }) => patch({ startingPoint: event.target.value })}
      />
      <div className="coach-intake-chips">
        {(["new", "stopped", "more"] as const).map((key) => {
          const label = t(`coach.intake.start.${key}`);
          return <Chip key={key} on={draft.startingPoint === label} onClick={() => patch({ startingPoint: label })}>{label}</Chip>;
        })}
      </div>
    </>}

    {stage === 3 && <>
      <div className="coach-intake-chips" role="group" aria-labelledby={`${id}-title`}>
        {MINUTES.map((minutes) => (
          <Chip key={minutes} on={draft.minutesPerDay === minutes} onClick={() => patch({ minutesPerDay: minutes })}>{t("coach.intake.week.minutes", { n: minutes })}</Chip>
        ))}
      </div>
      <h3 className="coach-intake-sub">{t("coach.intake.week.when")}</h3>
      <div className="coach-intake-chips">
        {TIMES.map((time) => (
          <Chip key={time} on={draft.preferredTimes?.includes(time) === true} onClick={() => patch({ preferredTimes: toggle(draft.preferredTimes, time) })}>{t(`coach.intake.week.${time}`)}</Chip>
        ))}
      </div>
      <h3 className="coach-intake-sub">{t("coach.intake.week.days")}</h3>
      <div className="coach-intake-chips coach-intake-days">
        {WEEK_ORDER.map((day) => (
          <Chip key={day} on={draft.days?.includes(day) === true} onClick={() => patch({ days: toggle(draft.days, day) })}>{t(`coach.intake.weekday.${day}`)}</Chip>
        ))}
      </div>
    </>}

    {stage === 4 && <>
      <div className="coach-intake-chips" role="group" aria-labelledby={`${id}-title`}>
        {OBSTACLES.filter((key) => key !== "pain" || bodyArea(draft.area)).map((key) => (
          <Chip key={key} on={draft.obstacles?.includes(key) === true} onClick={() => {
            const list: CoachIntakeObstacle[] = key === "none" ? (draft.obstacles?.includes("none") ? [] : ["none"]) : toggle((draft.obstacles ?? []).filter((o) => o !== "none"), key);
            patch({ obstacles: list });
          }}>{t(`coach.intake.obstacles.${key}`)}</Chip>
        ))}
      </div>
      <label className="coach-intake-sub" htmlFor={`${id}-note`}>{t("coach.intake.obstacles.more")}</label>
      <Textarea
        id={`${id}-note`} rows={2} maxLength={300} value={draft.obstacleNote ?? ""} disabled={busy}
        onChange={(event: { target: { value: string } }) => patch({ obstacleNote: event.target.value })}
      />
    </>}

    {stage === 5 && <>
      <div className="coach-intake-styles" role="radiogroup" aria-labelledby={`${id}-title`}>
        {STYLES.map((key) => (
          <button
            key={key} type="button" role="radio" aria-checked={style === key} className="coach-intake-style"
            onClick={() => patch({ style: key })}
          >
            <strong>{t(`coach.intake.style.${key}`)}</strong>
            <span>{t(`coach.intake.style.${key}Detail`)}</span>
          </button>
        ))}
      </div>
      <label className="coach-intake-sub" htmlFor={`${id}-why`}>{t("coach.intake.style.why")}</label>
      <Textarea
        id={`${id}-why`} rows={2} maxLength={300} value={draft.motivation ?? ""} disabled={busy}
        onChange={(event: { target: { value: string } }) => patch({ motivation: event.target.value })}
      />
    </>}

    {error && <p className="coach-intake-line coach-intake-error" role="alert">{error}</p>}
    <div className="coach-intake-actions">
      {stage > 1 && <Button type="button" variant="ghost" disabled={busy} onClick={back}>{t("coach.intake.back")}</Button>}
      <Button type="submit" variant="primary" busy={busy} disabled={!canNext || busy}>
        {stage < STAGES ? t("coach.intake.next") : busy ? t("coach.intake.building") : t("coach.intake.build")}
      </Button>
    </div>
    <button type="button" className="coach-intake-manual" onClick={onManual}>{t("coach.intake.manual")}</button>
  </form>;
}
