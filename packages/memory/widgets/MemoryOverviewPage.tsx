// Settings → Memory: the Space's rules for tidying memory, the projects they
// apply to, and whether the person's own notes are tidied by them too. A
// project's notes, its own rules and the model's help are on its Memory page,
// one click away.
import { useCallback, useEffect, useMemo, useState } from "react";
import ProjectGlyph from "../../../apps/web/src/components/ProjectGlyph.tsx";
import { EmptyState, ErrorState, ItemList, ItemRow, SettingsConflictNote, useSettingsDocument } from "../../../apps/web/src/components/settings/parts.tsx";
import { memoryError, personalUpkeepApi, upkeepApi, type MemoryUpkeepOverview, type MemoryUpkeepProjectSummary, type MemoryUpkeepView } from "../src/client.ts";
import { personalUpkeepSnapshot, personalUpkeepSpec, upkeepRulesSpec } from "./documents.ts";
import { ageOf } from "./fields.tsx";
import type { Translate } from "./i18n.ts";
import { ToggleSetting } from "./settingRows.tsx";
import { Btn } from "./ui.tsx";
import { UpkeepFields } from "./UpkeepSection.tsx";
import { changedBy, lastRunLabel, usageLabel } from "./upkeepText.ts";

type Props = {
  t: Translate;
  locale?: string;
  /** Open a project's Memory page (Project settings → Memory). */
  openProject?(projectId: string): void;
  announce(text: string): void;
};

/** Memory that is off last, then the most notes first. */
const order = (locale?: string) => (a: MemoryUpkeepProjectSummary, b: MemoryUpkeepProjectSummary): number =>
  Number(a.memoryOff) - Number(b.memoryOff) || b.usage.notes - a.usage.notes || a.name.localeCompare(b.name, locale);

/** The Space's rules, then whether they tidy the person's own notes too. */
function Rules({ t, locale, announce }: Pick<Props, "t" | "locale" | "announce">) {
  const rules = useSettingsDocument(upkeepRulesSpec(t));
  const [personalView, setPersonalView] = useState<MemoryUpkeepView | null>(null);
  const personal = useSettingsDocument(personalUpkeepSpec(setPersonalView, t));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const number = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const relative = useMemo(() => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }), [locale]);
  const count = (value: number) => number.format(value);
  const last = personalView?.lastRun;
  const canUndo = Boolean(last && !last.undone && changedBy(last) > 0);

  const undo = async () => {
    if (busy || !last) return;
    setBusy(true); setProblem("");
    try {
      const next = await personalUpkeepApi.undo(last.runId);
      setPersonalView(next);
      personal.applyRemote(personalUpkeepSnapshot(next));
      announce(t("memory.upkeep.undone", { count: count(next.lastRun?.undone?.reverted ?? 0) }));
    } catch (cause) {
      setProblem(memoryError(cause, t).message);
    } finally { setBusy(false); }
  };

  return (
    <section className="memory-section" aria-labelledby="memory-rules-heading" data-settings-item="memory.upkeep.schedule">
      <div className="memory-section-head"><div>
        <h3 id="memory-rules-heading">{t("memory.overview.rules")}</h3>
        <p className="memory-section-copy">{t("memory.overview.rulesCopy")}</p>
      </div></div>
      {rules.rejected && <div className="memory-notice memory-notice-error" role="alert">{rules.rejected}</div>}
      <SettingsConflictNote conflicts={rules.conflicts} onResolve={rules.resolve} />
      {rules.value ? (
        <div className="memory-settings">
          <UpkeepFields settings={rules.value} set={(patch) => rules.set(patch)} locked={rules.phase !== "ready"} t={t} {...(locale ? { locale } : {})} />
          <h4 className="memory-subheading" data-settings-item="memory.upkeep.personal">{t("memory.upkeep.personalHeading")}</h4>
          {personal.rejected && <div className="memory-notice memory-notice-error" role="alert">{personal.rejected}</div>}
          <SettingsConflictNote conflicts={personal.conflicts} onResolve={personal.resolve} />
          {personal.value
            ? <ToggleSetting label={t("memory.upkeep.personalInclude")} hint={t("memory.upkeep.personalDescription")} checked={personal.value.included}
                disabled={personal.phase !== "ready"} onChange={(included) => personal.set({ included })} />
            : personal.phase === "error"
              ? <ErrorState compact title={t("memory.upkeep.unavailable")} error={personal.loadFailure} onRetry={personal.reload} />
              : <p className="memory-help" role="status">{t("memory.loading")}</p>}
          {personalView?.usage && (personal.value?.included || last) && (
            <p className="memory-help">{usageLabel(t, personalView.usage, locale)} · {lastRunLabel(t, last, Date.now(), relative, count, ageOf)}</p>
          )}
          {problem && <div className="memory-notice memory-notice-error" role="alert">{problem}</div>}
          {canUndo && <div className="memory-actions"><Btn variant="ghost" onClick={() => void undo()} busy={busy} disabled={busy}>{t("memory.upkeep.undo")}</Btn></div>}
        </div>
      ) : rules.phase === "error"
        ? <ErrorState compact title={t("memory.upkeep.unavailable")} error={rules.loadFailure} onRetry={rules.reload} />
        : <p className="memory-help" role="status">{t("memory.loading")}</p>}
    </section>
  );
}

/** Each project's memory: how big it is, whether it keeps rules of its own
 * and when it was last tidied. A row opens the project's Memory page. */
function Projects({ t, locale, openProject }: Pick<Props, "t" | "locale" | "openProject">) {
  const [overview, setOverview] = useState<MemoryUpkeepOverview | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const relative = useMemo(() => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }), [locale]);

  const load = useCallback((signal?: AbortSignal) => {
    setFailure(null);
    upkeepApi.overview(signal).then(setOverview, (cause: unknown) => { if (!signal?.aborted) setFailure(cause); });
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const now = Date.now();
  const line = (project: MemoryUpkeepProjectSummary): string => project.memoryOff ? t("memory.overview.memoryOff")
    // Nothing to measure or tidy yet: one plain line, not "0 notes · 0 KB".
    : project.usage.notes === 0 ? t("memory.overview.noNotes")
      : `${usageLabel(t, project.usage, locale)} · ${project.lastRun ? t("memory.overview.tidied", { age: ageOf(project.lastRun.finishedAt, now, relative) }) : t("memory.overview.notTidied")}`;

  return (
    <section className="memory-section" aria-labelledby="memory-projects-heading">
      <div className="memory-section-head"><div>
        <h3 id="memory-projects-heading">{t("memory.overview.projects")}</h3>
        <p className="memory-section-copy">{t("memory.overview.projectsCopy")}</p>
      </div></div>
      {failure ? <ErrorState compact title={t("memory.overview.unavailable")} error={failure} onRetry={() => load()} />
        : !overview ? <p className="memory-help" role="status">{t("memory.loading")}</p>
          : overview.projects.length === 0 ? <EmptyState compact title={t("memory.overview.noProjects")} />
            : (
              <ItemList label={t("memory.overview.projects")}>
                {[...overview.projects].sort(order(locale)).map((project) => (
                  <ItemRow
                    key={project.projectId}
                    icon={<ProjectGlyph project={{ ...(project.icon ? { icon: project.icon } : {}), ...(project.color ? { color: project.color } : {}), ...(project.remote ? { remote: project.remote } : {}) }} />}
                    title={project.name}
                    {...(project.ownRules && !project.memoryOff ? { meta: t("memory.overview.ownRules") } : {})}
                    description={line(project)}
                    inactive={project.memoryOff}
                    {...(openProject ? { onOpen: () => openProject(project.projectId), openLabel: t("memory.overview.openProject", { name: project.name }) } : {})}
                  />
                ))}
              </ItemList>
            )}
    </section>
  );
}

export default function MemoryOverviewPage({ t, locale, openProject, announce }: Props) {
  return (
    <div className="pkg-memory memory-overview">
      <Rules t={t} {...(locale ? { locale } : {})} announce={announce} />
      <Projects t={t} {...(locale ? { locale } : {})} {...(openProject ? { openProject } : {})} />
    </div>
  );
}
