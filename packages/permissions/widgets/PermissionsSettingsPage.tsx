import { rootProjects, TOOL_SILENCE_MINUTES } from "@polyth/contracts";
import { PERMISSION_RISK_REASONS } from "../src/risk.ts";
import ProjectGlyph from "../../../apps/web/src/components/ProjectGlyph.tsx";
import { Notice, Select } from "../../../apps/web/src/components/ui/index.ts";
import {
  AdvancedSettings, EmptyState, ErrorState, Fold, ItemList, ItemRow, PageHead, ReadonlyRow, Row, Section, SettingsConflictNote,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { useStore } from "../../../apps/web/src/store.ts";
import {
  agreeToFullAccess,
  chooseProjectLevel,
  useApprovalDefaults,
  useApprovalDefaultsDocument,
  type ApprovalDefaultsDraft,
  type ApprovalDocument,
  type ApprovalLevel,
} from "./approvalDefaults.ts";
import { useToolSilenceDocument } from "./toolSilence.ts";
import { APPROVAL_LEVEL_OPTIONS, ApprovalLevelChoices, ApprovalLevelSummary, approvalLevelTitle as levelTitle } from "./levels.tsx";

/** Every reason a request stays with a person under Auto-Approve. The
 *  Judgment code is not an assessment result, so it is not listed. */
const STILL_ASKS = PERMISSION_RISK_REASONS.filter((reason) => reason !== "outside-task");

/** Space-wide and per-project approval defaults. Each choice autosaves;
 *  making Full access a default takes two separate warnings first. */
export default function PermissionsSettingsPage() {
  const doc = useApprovalDefaultsDocument();
  const facts = useApprovalDefaults(false);
  const draft = doc.value;

  if (!draft) {
    return (
      <>
        <PageHead blurb={tr("permissionbanner.settingsBlurb")} />
        <Section title={tr("permissionbanner.defaultLevelTitle")} hint={tr("permissionbanner.defaultLevelHint")} itemId="permissions.defaultLevel">
          {doc.phase === "error"
            ? <ErrorState compact error={doc.loadFailure} onRetry={doc.reload} />
            : <EmptyState compact busy title={tr("common.loading")} />}
        </Section>
      </>
    );
  }

  const canEdit = facts?.canEdit === true;
  const chooseSpace = async (level: ApprovalLevel) => {
    if (level === draft.level) return;
    if (level === "all" && !(await agreeToFullAccess())) return;
    doc.set({ level });
  };

  return (
    <>
      <PageHead blurb={tr("permissionbanner.settingsBlurb")} />
      <Section
        title={tr("permissionbanner.defaultLevelTitle")}
        hint={canEdit ? tr("permissionbanner.defaultLevelHint") : tr("permissionbanner.defaultLevelReadOnly")}
        itemId="permissions.defaultLevel"
      >
        {canEdit ? (
          <ApprovalLevelChoices
            label={tr("permissionbanner.defaultLevelTitle")}
            value={draft.level}
            onChange={(level) => void chooseSpace(level)}
            choices={APPROVAL_LEVEL_OPTIONS.map((option) => ({
              value: option.level,
              level: option.level,
              icon: option.icon,
              title: tr(option.title),
              detail: tr(option.detail),
            }))}
          />
        ) : (
          <ApprovalLevelSummary level={draft.level} />
        )}
        {draft.level === "all" && (
          <div className="approval-notice">
            <Notice tone="warning" heading={tr("permissionbanner.defaultFullAccessOnHeading")}>
              {tr("permissionbanner.defaultFullAccessOn")}
            </Notice>
          </div>
        )}
        <Fold title={tr("permissionbanner.stillAsks")}>
          <div className="approval-still-asks">
            <p>{tr("permissionbanner.stillAsksHint")}</p>
            <ul>
              {STILL_ASKS.map((reason) => <li key={reason}>{tr(`permissionbanner.reason.${reason}`)}</li>)}
            </ul>
          </div>
        </Fold>
      </Section>
      <ProjectLevels doc={doc} draft={draft} canEdit={canEdit} />
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
      <AdvancedSettings labels={[tr("permissionbanner.toolSilenceTitle")]} items={["permissions.toolSilence"]}>
        <SilentCommands canEdit={canEdit} />
      </AdvancedSettings>
    </>
  );
}

/** How long a command may stay silent in this Space before Polyth stops it.
 *  The approval defaults and this limit have the same editor. */
function SilentCommands({ canEdit }: { canEdit: boolean }) {
  const doc = useToolSilenceDocument();
  const label = tr("permissionbanner.toolSilenceLabel");
  const minutes = (count: number) => tr("permissionbanner.toolSilenceMinutes", { count });
  return (
    <Section title={tr("permissionbanner.toolSilenceTitle")} hint={canEdit || !doc.value ? undefined : tr("permissionbanner.toolSilenceReadOnly")}>
      {!doc.value ? (
        doc.phase === "error"
          ? <ErrorState compact error={doc.loadFailure} onRetry={doc.reload} />
          : <EmptyState compact busy title={tr("common.loading")} />
      ) : canEdit ? (
        <Row label={label} hint={tr("permissionbanner.toolSilenceHint")} itemId="permissions.toolSilence">
          <Select
            label={label}
            ariaLabel={label}
            searchable={false}
            value={String(doc.value.minutes)}
            options={TOOL_SILENCE_MINUTES.map((count) => ({ value: String(count), label: minutes(count) }))}
            onChange={(value) => {
              const next = TOOL_SILENCE_MINUTES.find((count) => String(count) === value);
              if (next) doc.set({ minutes: next });
            }}
          />
        </Row>
      ) : (
        <ReadonlyRow label={label} hint={tr("permissionbanner.toolSilenceHint")} value={minutes(doc.value.minutes)} itemId="permissions.toolSilence" />
      )}
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
    </Section>
  );
}

/** Every project of the Space with the level its chats start from. */
function ProjectLevels({ doc, draft, canEdit }: { doc: ApprovalDocument; draft: ApprovalDefaultsDraft; canEdit: boolean }) {
  const registry = useStore((store) => store.projectRegistry);
  const projects = registry.status === "ready" ? rootProjects(registry.projects) : [];
  const spaceDefault = tr("permissionbanner.useSpaceDefault", { level: levelTitle(draft.level) });
  return (
    <Section title={tr("permissionbanner.projectsTitle")} hint={tr("permissionbanner.projectsHint")} itemId="permissions.projects">
      {projects.length === 0 ? (
        <EmptyState compact icon="folder" title={tr("permissionbanner.projectsEmpty")} />
      ) : (
        <ItemList label={tr("permissionbanner.projectsTitle")} className="approval-projects">
          {projects.map((project) => {
            const own = draft.projects[project.id];
            const label = tr("permissionbanner.projectLevelFor", { project: project.name });
            return (
              <ItemRow
                key={project.id}
                icon={<ProjectGlyph project={project} />}
                title={project.name}
                description={project.path}
                data-approval-project={project.id}
                data-level={own ?? draft.level}
                data-autosave-row=""
                trailing={canEdit ? (
                  <Select
                    className="approval-project-level"
                    label={label}
                    ariaLabel={label}
                    searchable={false}
                    value={own ?? "inherit"}
                    options={[
                      { value: "inherit", label: spaceDefault },
                      ...APPROVAL_LEVEL_OPTIONS.map((option) => ({ value: option.level, label: tr(option.title) })),
                    ]}
                    onChange={(value) => void chooseProjectLevel(doc, project, value === "inherit" ? "inherit" : value as ApprovalLevel)}
                  />
                ) : (
                  <span className="set-row-value">{own ? levelTitle(own) : spaceDefault}</span>
                )}
              />
            );
          })}
        </ItemList>
      )}
    </Section>
  );
}
