// Upkeep in Memory settings: how this project's memory is tidied every day,
// what the last run did, and Run now / Undo. The settings autosave; the run
// report is the server's (see packages/memory/src/upkeepService.ts).
import { useMemo, useState } from "react";
import { ErrorState, SettingsConflictNote, useSettingsDocument } from "../../../apps/web/src/components/settings/parts.tsx";
import { memoryError, upkeepApi, type MemoryUpkeepReport, type MemoryUpkeepSettings, type MemoryUpkeepView } from "../src/client.ts";
import { MEMORY_UPKEEP_CANDIDATE_DAYS, MEMORY_UPKEEP_LOG_DAYS, MEMORY_UPKEEP_MAX_MODEL_CALLS, MEMORY_UPKEEP_UNUSED_DAYS } from "../src/contracts.ts";
import { upkeepSnapshot, upkeepSpec } from "./documents.ts";
import { ageOf } from "./fields.tsx";
import type { Translate } from "./i18n.ts";
import { NumberSetting, Setting, ToggleSetting } from "./settingRows.tsx";
import { Btn, Choice } from "./ui.tsx";

type Props = {
  projectId: string;
  t: Translate;
  locale?: string;
  /** The person may not change this project's memory. */
  readOnly: boolean;
  memoryOff: boolean;
  announce(text: string): void;
  /** A run or an undo changed records: the list should be read again. */
  onRecordsChanged(): void;
};

const daysLabel = (t: Translate, days: number): string => days === 0 ? t("memory.upkeep.never") : t(`memory.upkeep.after${days}`);

/** How many notes a run changed: what Undo would put back. */
const changedBy = (report: MemoryUpkeepReport): number => report.merged + (report.aged ?? 0) + report.archived + report.expired + report.flagged + report.unflagged
  + report.consolidated + (report.rewritten ?? 0) + (report.restructured ?? 0) + (report.pruned ?? 0) + (report.doubted ?? 0);

/** What a run did, in one line: only what happened is named, then what the
 * model read and roughly cost. */
export function upkeepSummary(t: Translate, report: MemoryUpkeepReport, count: (value: number) => string): string {
  const parts = ([
    ["merged", report.merged], ["aged", report.aged ?? 0], ["archived", report.archived], ["expired", report.expired], ["flagged", report.flagged],
    ["unflagged", report.unflagged], ["consolidated", report.consolidated], ["rewritten", report.rewritten ?? 0], ["restructured", report.restructured ?? 0],
    ["pruned", report.pruned ?? 0], ["doubted", report.doubted ?? 0],
  ] as const).filter(([, value]) => value > 0).map(([key, value]) => t(`memory.upkeep.count.${key}`, { count: count(value) }));
  if (report.reviewed) parts.push(t("memory.upkeep.count.reviewed", { count: count(report.reviewed) }));
  if (report.modelCalls > 0) parts.push(t("memory.upkeep.count.modelCalls", { count: count(report.modelCalls) }));
  if (report.modelTokens) parts.push(t("memory.upkeep.count.modelTokens", { count: count(report.modelTokens) }));
  return parts.length ? parts.join(" · ") : t("memory.upkeep.nothing");
}

export default function UpkeepSection({ projectId, t, locale, readOnly, memoryOff, announce, onRecordsChanged }: Props) {
  const [view, setView] = useState<MemoryUpkeepView | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const doc = useSettingsDocument(upkeepSpec(projectId, setView, t));
  const settings = doc.value;
  const number = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const relative = useMemo(() => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }), [locale]);
  const count = (value: number) => number.format(value);
  const locked = readOnly || doc.phase !== "ready";
  const set = (patch: Partial<MemoryUpkeepSettings>) => doc.set(patch);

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

  const last = view?.lastRun;
  const pending = last && last.pendingGroups > 0 && !last.undone;
  const pendingReview = settings?.modelReview && last && !last.undone ? last.pendingReview ?? 0 : 0;
  const canUndo = Boolean(last && !last.undone && changedBy(last) > 0);
  const modelOn = Boolean(settings?.modelReview || settings?.modelConsolidation);
  // A pass stays switchable off; on needs a model to run with.
  const modelLocked = (on: boolean) => locked || (!on && !view?.modelReady);
  const modelLine = view?.model
    ? t(view.model.source === "utility" ? "memory.upkeep.modelUtility" : "memory.upkeep.modelAccount", { model: view.model.modelID })
    : t("memory.upkeep.modelNotReady");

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
          <ToggleSetting label={t("memory.upkeep.enabled")} hint={t("memory.upkeep.enabledHint")} checked={settings.enabled} disabled={locked} onChange={(enabled) => set({ enabled })} />
          <ToggleSetting label={t("memory.upkeep.merge")} checked={settings.mergeDuplicates} disabled={locked} onChange={(mergeDuplicates) => set({ mergeDuplicates })} />
          <Setting label={t("memory.upkeep.archiveLogs")} hint={t("memory.upkeep.archiveLogsHint")}>
            <Choice label={t("memory.upkeep.archiveLogs")} value={String(settings.archiveLogsDays)} disabled={locked} align="end"
              onChange={(value) => set({ archiveLogsDays: Number(value) })}
              options={[...new Set([...MEMORY_UPKEEP_LOG_DAYS, settings.archiveLogsDays])].sort((a, b) => (a || Infinity) - (b || Infinity)).map((days) => ({ value: String(days), label: daysLabel(t, days) }))} />
          </Setting>
          <Setting label={t("memory.upkeep.archiveUnused")}>
            <Choice label={t("memory.upkeep.archiveUnused")} value={String(settings.archiveUnusedDays)} disabled={locked} align="end"
              onChange={(value) => set({ archiveUnusedDays: Number(value) })}
              options={[...new Set([...MEMORY_UPKEEP_UNUSED_DAYS, settings.archiveUnusedDays])].sort((a, b) => (a || Infinity) - (b || Infinity)).map((days) => ({ value: String(days), label: daysLabel(t, days) }))} />
          </Setting>
          <Setting label={t("memory.upkeep.expireCandidates")}>
            <Choice label={t("memory.upkeep.expireCandidates")} value={String(settings.expireCandidatesDays)} disabled={locked} align="end"
              onChange={(value) => set({ expireCandidatesDays: Number(value) })}
              options={[...new Set([...MEMORY_UPKEEP_CANDIDATE_DAYS, settings.expireCandidatesDays])].sort((a, b) => (a || Infinity) - (b || Infinity)).map((days) => ({ value: String(days), label: daysLabel(t, days) }))} />
          </Setting>
          <ToggleSetting label={t("memory.upkeep.checkFiles")} hint={t("memory.upkeep.checkFilesHint")} checked={settings.checkFileReferences} disabled={locked} onChange={(checkFileReferences) => set({ checkFileReferences })} />
          <h4 className="memory-subheading">{t("memory.upkeep.modelHeading")}</h4>
          <p className="memory-help">{modelLine}</p>
          <ToggleSetting label={t("memory.upkeep.review")} hint={t("memory.upkeep.reviewHint")}
            checked={settings.modelReview} disabled={modelLocked(settings.modelReview)} onChange={(modelReview) => set({ modelReview })} />
          <ToggleSetting label={t("memory.upkeep.model")} hint={t("memory.upkeep.modelHint")}
            checked={settings.modelConsolidation} disabled={modelLocked(settings.modelConsolidation)} onChange={(modelConsolidation) => set({ modelConsolidation })} />
          {modelOn && <NumberSetting label={t("memory.upkeep.modelCalls")} hint={t("memory.upkeep.modelCallsHint")} value={settings.modelCallsPerRun} min={1} max={MEMORY_UPKEEP_MAX_MODEL_CALLS} disabled={locked} onCommit={(modelCallsPerRun) => set({ modelCallsPerRun })} />}
        </div>
      ) : doc.phase === "error"
        ? <ErrorState compact title={t("memory.upkeep.unavailable")} error={doc.loadFailure} onRetry={doc.reload} />
        : <p className="memory-help" role="status">{t("memory.loading")}</p>}
      {view && (
        <div className="memory-upkeep-status" aria-live="polite">
          <p className="memory-help">
            {memoryOff ? t("memory.upkeep.memoryOff")
              : last ? t("memory.upkeep.lastRun", { age: ageOf(last.finishedAt, Date.now(), relative), summary: upkeepSummary(t, last, count) })
                : t("memory.upkeep.notRun")}
          </p>
          {last?.undone && <p className="memory-help">{t("memory.upkeep.undone", { count: count(last.undone.reverted) })}</p>}
          {pending && <p className="memory-help">{t(settings?.modelConsolidation ? "memory.upkeep.pendingModel" : "memory.upkeep.pending", { count: count(last.pendingGroups) })}</p>}
          {pendingReview > 0 && <p className="memory-help">{t("memory.upkeep.pendingReview", { count: count(pendingReview) })}</p>}
          {last?.notes?.map((note) => <p key={note} className="memory-help">{t(`memory.upkeep.note.${note}`)}</p>)}
          {problem && <div className="memory-notice memory-notice-error" role="alert">{problem}</div>}
          <div className="memory-actions">
            <Btn onClick={() => void act(() => upkeepApi.run(projectId), (next) => next.lastRun ? t("memory.upkeep.ran", { summary: upkeepSummary(t, next.lastRun, count) }) : t("memory.upkeep.nothing"))} busy={busy} disabled={busy || readOnly || memoryOff}>{t("memory.upkeep.run")}</Btn>
            {canUndo && <Btn variant="ghost" onClick={() => void act(() => upkeepApi.undo(projectId, last!.runId), (next) => t("memory.upkeep.undone", { count: count(next.lastRun?.undone?.reverted ?? 0) }))} disabled={busy || readOnly}>{t("memory.upkeep.undo")}</Btn>}
          </div>
        </div>
      )}
    </section>
  );
}
