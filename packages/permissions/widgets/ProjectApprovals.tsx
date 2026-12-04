import type { Project } from "@polyth/contracts";
import { BackIcon, Button } from "../../../apps/web/src/components/ui/index.ts";
import { EmptyState, ErrorState, SettingsConflictNote } from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { chooseProjectLevel, useApprovalDefaults, useApprovalDefaultsDocument, type ApprovalLevel } from "./approvalDefaults.ts";
import { APPROVAL_LEVEL_OPTIONS, ApprovalLevelChoices, ApprovalLevelSummary, approvalLevelOption, approvalLevelTitle as levelTitle } from "./levels.tsx";

/** Project settings → Approvals: the level this project's chats start from,
 *  or the Space's. The same rules (and the same autosaved document) as
 *  Settings → Permissions; the dialog's footer shows the save status. */
export default function ProjectApprovals({ project, onBack }: { project: Project; onBack(): void }) {
  const doc = useApprovalDefaultsDocument();
  const facts = useApprovalDefaults(false);
  const state = doc.value;

  const body = () => {
    if (!state) {
      return doc.phase === "error"
        ? <ErrorState compact error={doc.loadFailure} onRetry={doc.reload} />
        : <EmptyState compact busy title={tr("common.loading")} />;
    }
    const own = state.projects[project.id];
    if (facts?.canEdit !== true) {
      return own
        ? <ApprovalLevelSummary level={own} />
        : (
          <ApprovalLevelSummary
            level={state.level}
            title={tr("permissionbanner.followSpace")}
            detail={tr("permissionbanner.followSpaceDetail", { level: levelTitle(state.level) })}
          />
        );
    }
    const space = approvalLevelOption(state.level);
    return (
      <ApprovalLevelChoices<ApprovalLevel | "inherit">
        label={tr("permissionbanner.projectLevelFor", { project: project.name })}
        value={own ?? "inherit"}
        onChange={(value) => void chooseProjectLevel(doc, project, value)}
        choices={[
          {
            value: "inherit",
            level: state.level,
            icon: space.icon,
            title: tr("permissionbanner.followSpace"),
            detail: tr("permissionbanner.followSpaceDetail", { level: tr(space.title) }),
          },
          ...APPROVAL_LEVEL_OPTIONS.map((option) => ({
            value: option.level,
            level: option.level,
            icon: option.icon,
            title: tr(option.title),
            detail: tr(option.detail),
          })),
        ]}
      />
    );
  };

  return (
    <div className="approval-project-page">
      <div className="approval-project-intro">
        <Button size="sm" variant="ghost" iconStart={BackIcon} onClick={onBack}>{tr("common.back")}</Button>
      </div>
      <p className="approval-project-hint ui-meta">{tr("permissionbanner.projectSettingsHint")}</p>
      {body()}
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
    </div>
  );
}
