// Tidying a project's memory: by the Space's rules (Settings → Memory) or
// rules of its own, the model's help (always the project's own choice), what
// the last run did, and Tidy now / Undo. The settings autosave; the run report
// is the server's (see packages/memory/src/upkeepService.ts). The rows of the
// rules are also what Settings → Memory shows for the Space's rules.
import { useMemo, useState } from "react";
import { ErrorState, SettingsConflictNote, useSettingsDocument } from "../../../apps/web/src/components/settings/parts.tsx";
import { memoryError, type MemoryUpkeepSettings, type MemoryUpkeepView } from "../src/client.ts";
import {
  MEMORY_UPKEEP_CANDIDATE_DAYS, MEMORY_UPKEEP_EVERY_HOURS, MEMORY_UPKEEP_KIB_LIMITS, MEMORY_UPKEEP_LOG_DAYS, MEMORY_UPKEEP_MAX_MODEL_CALLS,
  MEMORY_UPKEEP_NOTE_LIMITS, MEMORY_UPKEEP_UNUSED_DAYS,
} from "../src/contracts.ts";
import { upkeepEndpoints, upkeepSnapshot, upkeepSpec } from "./documents.ts";
import { ageOf } from "./fields.tsx";
import type { Translate } from "./i18n.ts";
import { NumberSetting, Setting, ToggleSetting } from "./settingRows.tsx";
import { Btn, Choice } from "./ui.tsx";
import {
  browserTimeZone, changedBy, everyLabel, hourLabel, kibLimitLabel, lastRunLabel, notesLimitLabel, scheduleLabel, upkeepSummary, usageLabel, weekdayLabel,
} from "./upkeepText.ts";

const daysLabel = (t: Translate, days: number): string => days === 0 ? t("memory.upkeep.never") : t(`memory.upkeep.after${days}`);
/** The preset values plus whatever is stored, in order, "never" last. */
const presets = (values: readonly number[], current: number): number[] => [...new Set([...values, current])].sort((a, b) => (a || Infinity) - (b || Infinity));

type FieldsProps = {
  settings: MemoryUpkeepSettings;
  set(patch: Partial<MemoryUpkeepSettings>): void;
  locked: boolean;
  t: Translate;
  locale?: string;
};

/** When tidying runs. Rows only, as in `UpkeepLimits` and `UpkeepActions`:
 * Settings → Memory and a project's own rules place them. */
export function UpkeepSchedule({ settings, set, locked, t, locale }: FieldsProps) {
  // The hour and weekday are read on the clock of whoever sets them.
  const setSchedule = (patch: Partial<MemoryUpkeepSettings>) => set({ ...patch, timeZone: browserTimeZone() });
  // "No schedule" is one of the choices: the limits still start a run.
  const cadenceValue = !settings.enabled ? "off" : settings.cadence === "interval" ? `interval:${settings.everyHours}` : settings.cadence;
  const cadenceOptions = [
    ...presets(MEMORY_UPKEEP_EVERY_HOURS, settings.everyHours).map((hours) => ({ value: `interval:${hours}`, label: everyLabel(t, hours) })),
    { value: "daily", label: t("memory.upkeep.daily") },
    { value: "weekly", label: t("memory.upkeep.weekly") },
    { value: "off", label: t("memory.upkeep.scheduleOff") },
  ];
  const onCadence = (value: string) => value === "off" ? setSchedule({ enabled: false })
    : value.startsWith("interval:") ? setSchedule({ enabled: true, cadence: "interval", everyHours: Number(value.slice("interval:".length)) })
      : setSchedule({ enabled: true, cadence: value as MemoryUpkeepSettings["cadence"] });
  const zone = settings.timeZone || browserTimeZone();
  const hours = Array.from({ length: 24 }, (_, hour) => ({ value: String(hour), label: hourLabel(hour) }));
  const days = [1, 2, 3, 4, 5, 6, 0].map((day) => ({ value: String(day), label: weekdayLabel(day, locale) }));

  return (
    <>
      <Setting label={t("memory.upkeep.cadence")}>
        <Choice label={t("memory.upkeep.cadence")} value={cadenceValue} disabled={locked} align="end" onChange={onCadence} options={cadenceOptions} />
      </Setting>
      {settings.enabled && settings.cadence === "weekly" && (
        <Setting label={t("memory.upkeep.weekday")}>
          <Choice label={t("memory.upkeep.weekday")} value={String(settings.weekday)} disabled={locked} align="end" onChange={(value) => setSchedule({ weekday: Number(value) })} options={days} />
        </Setting>
      )}
      {settings.enabled && settings.cadence !== "interval" && (
        <Setting label={t("memory.upkeep.hour")} hint={t("memory.upkeep.zone", { zone })}>
          <Choice label={t("memory.upkeep.hour")} value={String(settings.hour)} disabled={locked} align="end" onChange={(value) => setSchedule({ hour: Number(value) })} options={hours} />
        </Setting>
      )}
    </>
  );
}

/** The sizes that start a tidy-up between two scheduled ones. */
export function UpkeepLimits({ settings, set, locked, t, locale }: FieldsProps) {
  const number = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  return (
    <>
      <Setting label={t("memory.upkeep.maxNotes")} hint={t("memory.upkeep.limitHint")}>
        <Choice label={t("memory.upkeep.maxNotes")} value={String(settings.maxNotes)} disabled={locked} align="end" onChange={(value) => set({ maxNotes: Number(value) })}
          options={presets(MEMORY_UPKEEP_NOTE_LIMITS, settings.maxNotes).map((notes) => ({ value: String(notes), label: notesLimitLabel(t, notes, locale) }))} />
      </Setting>
      <Setting label={t("memory.upkeep.maxKib")}>
        <Choice label={t("memory.upkeep.maxKib")} value={String(settings.maxKib)} disabled={locked} align="end" onChange={(value) => set({ maxKib: Number(value) })}
          options={presets(MEMORY_UPKEEP_KIB_LIMITS, settings.maxKib).map((kib) => ({ value: String(kib), label: kibLimitLabel(t, kib, number) }))} />
      </Setting>
    </>
  );
}

/** What a tidy-up does to the notes. */
export function UpkeepActions({ settings, set, locked, t }: FieldsProps) {
  return (
    <>
      <ToggleSetting label={t("memory.upkeep.merge")} checked={settings.mergeDuplicates} disabled={locked} onChange={(mergeDuplicates) => set({ mergeDuplicates })} />
      <Setting label={t("memory.upkeep.archiveLogs")} hint={t("memory.upkeep.archiveLogsHint")}>
        <Choice label={t("memory.upkeep.archiveLogs")} value={String(settings.archiveLogsDays)} disabled={locked} align="end"
          onChange={(value) => set({ archiveLogsDays: Number(value) })}
          options={presets(MEMORY_UPKEEP_LOG_DAYS, settings.archiveLogsDays).map((days) => ({ value: String(days), label: daysLabel(t, days) }))} />
      </Setting>
      <Setting label={t("memory.upkeep.archiveUnused")}>
        <Choice label={t("memory.upkeep.archiveUnused")} value={String(settings.archiveUnusedDays)} disabled={locked} align="end"
          onChange={(value) => set({ archiveUnusedDays: Number(value) })}
          options={presets(MEMORY_UPKEEP_UNUSED_DAYS, settings.archiveUnusedDays).map((days) => ({ value: String(days), label: daysLabel(t, days) }))} />
      </Setting>
      <Setting label={t("memory.upkeep.expireCandidates")}>
        <Choice label={t("memory.upkeep.expireCandidates")} value={String(settings.expireCandidatesDays)} disabled={locked} align="end"
          onChange={(value) => set({ expireCandidatesDays: Number(value) })}
          options={presets(MEMORY_UPKEEP_CANDIDATE_DAYS, settings.expireCandidatesDays).map((days) => ({ value: String(days), label: daysLabel(t, days) }))} />
      </Setting>
      <ToggleSetting label={t("memory.upkeep.checkFiles")} hint={t("memory.upkeep.checkFilesHint")} checked={settings.checkFileReferences} disabled={locked} onChange={(checkFileReferences) => set({ checkFileReferences })} />
    </>
  );
}

type Props = {
  projectId: string;
  t: Translate;
  locale?: string;
  /** The person may not change this upkeep. */
  readOnly: boolean;
  memoryOff: boolean;
  announce(text: string): void;
  /** A run or an undo changed records: the list should be read again. */
  onRecordsChanged(): void;
  /** Settings → Memory, where the Space's rules are changed. */
  openRules?(): void;
};

export default function UpkeepSection({ projectId, t, locale, readOnly, memoryOff, announce, onRecordsChanged, openRules }: Props) {
  const [view, setView] = useState<MemoryUpkeepView | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const endpoints = upkeepEndpoints(projectId);
  const doc = useSettingsDocument(upkeepSpec(projectId, setView, t));
  const settings = doc.value;
  const number = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const relative = useMemo(() => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }), [locale]);
  const count = (value: number) => number.format(value);
  const locked = readOnly || doc.phase !== "ready";

  const act = async (request: () => Promise<MemoryUpkeepView>, done: (next: MemoryUpkeepView) => string) => {
    if (busy) return;
    setBusy(true); setProblem("");
    try {
      const next = await request();
      setView(next);
      doc.applyRemote(upkeepSnapshot(next));
      announce(done(next));
      onRecordsChanged();
    } catch (cause) {
      setProblem(memoryError(cause, t).message);
    } finally { setBusy(false); }
  };

  const rules = settings && { settings, set: (patch: Partial<MemoryUpkeepSettings>) => doc.set(patch), locked, t, ...(locale ? { locale } : {}) };
  const last = view?.lastRun;
  const pending = last && last.pendingGroups > 0 && !last.undone;
  const pendingReview = settings?.modelReview && last && !last.undone ? last.pendingReview ?? 0 : 0;
  const canUndo = Boolean(last && !last.undone && changedBy(last) > 0);
  const modelLine = view?.model
    ? t(view.model.source === "utility" ? "memory.upkeep.modelUtility" : "memory.upkeep.modelAccount", { model: view.model.modelID })
    : t("memory.upkeep.modelNotReady");
  // A pass stays switchable off; on needs a model to run with.
  const modelLocked = (on: boolean) => locked || (!on && !view?.modelReady);
  const now = Date.now();
  const next = settings?.enabled && view?.nextRunAt !== undefined && !memoryOff
    ? t("memory.upkeep.nextRun", { age: view.nextRunAt <= now ? t("memory.upkeep.soon") : ageOf(view.nextRunAt, now, relative) })
    : "";
  const plan = settings ? [scheduleLabel(t, settings, locale), ...(next ? [next] : [])].join(" · ") : "";

  return (
    <section className="memory-section" aria-labelledby="memory-upkeep-heading">
      <div className="memory-section-head"><div>
        <h3 id="memory-upkeep-heading">{t("memory.upkeep.heading")}</h3>
        <p className="memory-section-copy">{t("memory.upkeep.description")}</p>
      </div></div>
      {doc.rejected && <div className="memory-notice memory-notice-error" role="alert">{doc.rejected}</div>}
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
      {settings ? (
        <div className="memory-settings" aria-disabled={locked}>
          <ToggleSetting label={t("memory.upkeep.ownRules")} hint={t(settings.ownRules ? "memory.upkeep.ownHint" : "memory.upkeep.followsHint")}
            checked={settings.ownRules} disabled={locked} onChange={(ownRules) => doc.set({ ownRules })} />
          {!settings.ownRules && openRules && (
            <div className="memory-actions">
              <Btn onClick={openRules}>{t("memory.upkeep.openRules")}</Btn>
            </div>
          )}
          {settings.ownRules && rules && <>
            <h4 className="memory-subheading">{t("memory.upkeep.whenHeading")}</h4>
            <UpkeepSchedule {...rules} />
            <UpkeepLimits {...rules} />
            <h4 className="memory-subheading">{t("memory.upkeep.whatHeading")}</h4>
            <UpkeepActions {...rules} />
          </>}
          <h4 className="memory-subheading">{t("memory.upkeep.modelHeading")}</h4>
          <p className="memory-help">{modelLine}</p>
          <ToggleSetting label={t("memory.upkeep.review")} hint={t("memory.upkeep.reviewHint")}
            checked={settings.modelReview} disabled={modelLocked(settings.modelReview)} onChange={(modelReview) => doc.set({ modelReview })} />
          <ToggleSetting label={t("memory.upkeep.model")} hint={t("memory.upkeep.modelHint")}
            checked={settings.modelConsolidation} disabled={modelLocked(settings.modelConsolidation)} onChange={(modelConsolidation) => doc.set({ modelConsolidation })} />
          {(settings.modelReview || settings.modelConsolidation) && <NumberSetting label={t("memory.upkeep.modelCalls")} hint={t("memory.upkeep.modelCallsHint")} value={settings.modelCallsPerRun} min={1} max={MEMORY_UPKEEP_MAX_MODEL_CALLS} disabled={locked} onCommit={(modelCallsPerRun) => doc.set({ modelCallsPerRun })} />}
        </div>
      ) : doc.phase === "error"
        ? <ErrorState compact title={t("memory.upkeep.unavailable")} error={doc.loadFailure} onRetry={doc.reload} />
        : <p className="memory-help" role="status">{t("memory.loading")}</p>}
      {view && (
        <div className="memory-upkeep-status" aria-live="polite">
          {view.usage && <p className="memory-help">{usageLabel(t, view.usage, locale)}{memoryOff ? "" : ` · ${plan}`}</p>}
          <p className="memory-help">{memoryOff ? t("memory.upkeep.memoryOff") : lastRunLabel(t, last, now, relative, count, ageOf)}</p>
          {last?.undone && <p className="memory-help">{t("memory.upkeep.undone", { count: count(last.undone.reverted) })}</p>}
          {pending && <p className="memory-help">{t(settings?.modelConsolidation ? "memory.upkeep.pendingModel" : "memory.upkeep.pending", { count: count(last.pendingGroups) })}</p>}
          {pendingReview > 0 && <p className="memory-help">{t("memory.upkeep.pendingReview", { count: count(pendingReview) })}</p>}
          {last?.notes?.map((note) => <p key={note} className="memory-help">{t(`memory.upkeep.note.${note}`)}</p>)}
          {problem && <div className="memory-notice memory-notice-error" role="alert">{problem}</div>}
          <div className="memory-actions">
            <Btn onClick={() => void act(endpoints.run, (next) => next.lastRun ? t("memory.upkeep.ran", { summary: upkeepSummary(t, next.lastRun, count) }) : t("memory.upkeep.nothing"))} busy={busy} disabled={busy || readOnly || memoryOff}>{t("memory.upkeep.run")}</Btn>
            {canUndo && <Btn variant="ghost" onClick={() => void act(() => endpoints.undo(last!.runId), (next) => t("memory.upkeep.undone", { count: count(next.lastRun?.undone?.reverted ?? 0) }))} disabled={busy || readOnly}>{t("memory.upkeep.undo")}</Btn>}
          </div>
        </div>
      )}
    </section>
  );
}
