import { useEffect, useRef, useState } from "react";
import type { HarnessSnapshot, ModelDescriptor } from "@polyth/contracts";
import { createApiTransport } from "@polyth/web-sdk";
import { Select, Skeleton, Textarea } from "@polyth/web/ui";
import ModelPicker from "@polyth/models/model-picker";
import {
  defineSettingsDocument, ErrorState, ReadonlyRow, ResetLink, Row, Section, Seg, SettingsConflictNote, Toggle, useSettingsDocument,
  type SettingsTextBinding, type SettingsDocumentSpec,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { COMMIT_RULE_MAX, type CommitDetails, type CommitSettings, type CommitStyle } from "../src/commitSettings.ts";

const api = createApiTransport();
type Snapshot = { revision: number; settings: CommitSettings; canEdit?: boolean };

type CustomModel = NonNullable<CommitSettings["model"]>;

/** The autosaved record: the style flat (so each rule is its own field) and in
 *  its full shape. `canEdit` is the server's answer and is never sent. */
interface CommitRecord extends CommitStyle {
  canEdit: boolean;
  mode: CommitSettings["mode"];
  /** One-item list so it merges as a whole: a conflict can never mix the ids
   *  of two different models. */
  model?: [CustomModel];
}

const STANDARD: CommitStyle = { titleRule: "", detailsRule: "", details: "auto", matchHistory: false };
/** From here on the field shows how much room is left. */
const RULE_COUNT_FROM = 1200;

type StyleId = "standard" | "brackets" | "conventional";

/** Ready-made styles. Their text is per locale (a Ukrainian rule still asks
 *  for English commits); the examples are commit messages, so English. */
const STYLES: readonly { id: StyleId; label: () => string; title: () => string; details: () => string; example: { title: string; details: string } }[] = [
  {
    id: "standard",
    label: () => tr("gitsettings.commitStyleStandard"),
    title: () => "",
    details: () => "",
    example: { title: "Fix sign-in on slow connections", details: "Wait for the session cookie before redirecting, so a slow\nnetwork no longer lands on the sign-in page again." },
  },
  {
    id: "brackets",
    label: () => tr("gitsettings.commitStyleBrackets"),
    title: () => tr("gitsettings.commitTemplateBracketsTitle"),
    details: () => tr("gitsettings.commitTemplateBracketsDetails"),
    example: { title: "[Fix] Sign-in on slow connections", details: "Wait for the session cookie before redirecting, so a slow\nnetwork no longer lands on the sign-in page again." },
  },
  {
    id: "conventional",
    label: () => tr("gitsettings.commitStyleConventional"),
    title: () => tr("gitsettings.commitTemplateConventionalTitle"),
    details: () => tr("gitsettings.commitTemplateConventionalDetails"),
    example: { title: "fix(auth): wait for session cookie", details: "A slow network could redirect before the cookie was stored\nand show the sign-in page again." },
  },
];

/** The ready-made style the rules are, or null for the person's own. */
export function matchCommitStyle(style: Pick<CommitStyle, "titleRule" | "detailsRule">): StyleId | null {
  const title = style.titleRule.trim();
  const details = style.detailsRule.trim();
  return STYLES.find((entry) => entry.title() === title && entry.details() === details)?.id ?? null;
}

function recordOf({ settings, canEdit }: { settings: CommitSettings; canEdit?: boolean }): CommitRecord {
  return {
    canEdit: canEdit !== false,
    mode: settings.mode,
    ...STANDARD,
    ...settings.style,
    ...(settings.mode === "custom" && settings.model ? { model: [settings.model] as [CustomModel] } : {}),
  };
}

const styleOf = ({ titleRule, detailsRule, details, matchHistory }: CommitRecord): CommitStyle => ({ titleRule, detailsRule, details, matchHistory });

/** What a save sends. */
function settingsOf(record: CommitRecord): CommitSettings {
  const style = styleOf(record);
  return {
    mode: record.mode,
    ...(record.mode === "custom" && record.model ? { model: record.model[0] } : {}),
    style: { ...style, titleRule: style.titleRule.trim(), detailsRule: style.detailsRule.trim() },
  };
}

const isStandardStyle = (style: CommitStyle): boolean => !style.titleRule.trim() && !style.detailsRule.trim() && style.details === "auto" && !style.matchHistory;

// The rules are instructions for every member's next commit: sent when the
// person leaves the field (never mid-sentence), and the same rule changed
// elsewhere is asked about rather than overwritten.
export const commitSettingsSpec: SettingsDocumentSpec<CommitRecord> = defineSettingsDocument<CommitRecord>({
  id: "git.commit-settings",
  load: async () => {
    const next = await api.get<Snapshot>("/api/git/commit-settings");
    return { value: recordOf(next), revision: next.revision };
  },
  save: async (value, expectedRevision) => {
    const next = await api.put<Snapshot>("/api/git/commit-settings", { settings: settingsOf(value), expectedRevision });
    // The PUT answer carries no access flag: only an editor gets this far.
    return { value: recordOf({ ...next, canEdit: value.canEdit }), revision: next.revision };
  },
  validate: (value) => value.mode === "custom" && !value.model ? tr("gitsettings.customModelNeeded") : null,
  longText: ["titleRule", "detailsRule"],
  labels: () => ({
    mode: tr("gitsettings.commitModel"),
    model: tr("gitsettings.customModel"),
    titleRule: tr("gitsettings.commitTitleRule"),
    detailsRule: tr("gitsettings.commitDetailsRule"),
    details: tr("gitsettings.commitDetails"),
    matchHistory: tr("gitsettings.commitHistory"),
  }),
  textCommit: "blur",
});

/** A rule field: named by its row's <label htmlFor>, grows with its text up
 *  to 14 lines (a full template on a phone) and then scrolls. */
function RuleField({ id, placeholder, ...binding }: SettingsTextBinding & { id: string; placeholder: string }) {
  const { value } = binding;
  return (
    <>
      <Textarea
        id={id}
        className="git-commit-rule"
        autoGrow
        minRows={2}
        maxRows={14}
        maxLength={COMMIT_RULE_MAX}
        placeholder={placeholder}
        {...binding}
      />
      {value.length >= RULE_COUNT_FROM && (
        <p className="git-commit-note ui-meta">
          {tr("gitsettings.commitRuleCount", { count: value.length.toLocaleString(), max: COMMIT_RULE_MAX.toLocaleString() })}
        </p>
      )}
    </>
  );
}

/** A fixed example for a ready-made style. For the person's own rules it
 *  points an editor at Generate instead; a reader gets nothing. */
function Example({ style, editable }: { style: CommitStyle; editable: boolean }) {
  const known = STYLES.find((entry) => entry.id === matchCommitStyle(style));
  if (!known) return editable ? <p className="git-commit-example-own ui-meta">{tr("gitsettings.commitExampleOwn")}</p> : null;
  const message = style.details === "never" ? known.example.title : `${known.example.title}\n\n${known.example.details}`;
  return (
    <div className="git-commit-example">
      <div className="git-commit-example-label ui-meta">
        {style.details === "auto" ? tr("gitsettings.commitExampleAuto") : tr("gitsettings.commitExample")}
      </div>
      <pre>{message}</pre>
    </div>
  );
}

/** How Polyth writes commit messages, for the whole Space: which model, and
 *  the title and details rules it follows. Every change saves itself. */
export default function CommitMessageSettings({ projectId }: { projectId?: string }) {
  const doc = useSettingsDocument(commitSettingsSpec);
  const [models, setModels] = useState<ModelDescriptor[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState<unknown>(null);
  const [modelsReload, setModelsReload] = useState(0);
  // "Your own rules" chosen on a Standard style: open the empty fields.
  const [ownOpen, setOwnOpen] = useState(false);
  // A record kept from an earlier visit is read again: another admin may have
  // changed the rules, or this person's access.
  const revisit = useRef(doc.phase === "ready");
  const [access, setAccess] = useState<boolean>();
  // Choosing "Custom" again brings the last picked model back.
  const lastModel = useRef<[CustomModel]>(undefined);
  if (doc.value?.model) lastModel.current = doc.value.model;

  useEffect(() => {
    if (!revisit.current) return;
    let live = true;
    void commitSettingsSpec.load().then((fresh) => {
      if (!live) return;
      setAccess(fresh.value.canEdit);
      doc.applyRemote(fresh);
    }, () => { /* the kept record stays; a save still meets the server's check */ });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setModelsLoading(true); setModels([]); setModelsError(null);
    const scope = projectId ? `&projectId=${encodeURIComponent(projectId)}` : "";
    void api.get<HarnessSnapshot[]>(`/api/harnesses/snapshots?detail=1${scope}`, { signal: controller.signal }).then((rows) => {
      if (!controller.signal.aborted) setModels(rows.flatMap((row) => (row.catalog?.models ?? []).map((model) => ({ ...model, harnessId: model.harnessId ?? row.identity.id }))));
    }).catch((error: unknown) => { if (!controller.signal.aborted) setModelsError(error ?? new Error("models unavailable")); }).finally(() => { if (!controller.signal.aborted) setModelsLoading(false); });
    return () => controller.abort();
  }, [projectId, modelsReload]);

  const record = doc.value;
  const canEdit = (access ?? record?.canEdit) !== false;

  const modeLabel = (mode: CommitRecord["mode"]) => mode === "session" ? tr("gitsettings.modeSession")
    : mode === "small" ? tr("gitsettings.modeSmall") : tr("gitsettings.modeCustom");
  const modeHint = (mode: CommitRecord["mode"]) => mode === "session" ? tr("gitsettings.commitModelHintSession")
    : mode === "small" ? tr("gitsettings.commitModelHintSmall") : tr("gitsettings.commitModelHintCustom");
  const detailsLabel = (details: CommitDetails) => details === "auto" ? tr("gitsettings.commitDetailsAuto")
    : details === "always" ? tr("gitsettings.commitDetailsAlways") : tr("gitsettings.commitDetailsNever");

  const hint = canEdit ? tr("gitsettings.commitMessagesHint") : `${tr("gitsettings.commitMessagesHint")} ${tr("gitsettings.commitMessagesReadonly")}`;

  if (doc.phase === "error") {
    return (
      <Section title={tr("gitsettings.commitMessages")} hint={hint} itemId="git.commitMessages">
        <ErrorState compact title={tr("gitsettings.loadSettingsError")} error={doc.loadFailure} onRetry={doc.reload} />
      </Section>
    );
  }

  if (!record) {
    return (
      <Section title={tr("gitsettings.commitMessages")} hint={tr("gitsettings.commitMessagesHint")} itemId="git.commitMessages">
        <div className="git-commit-loading" aria-busy="true" aria-label={tr("gitsettings.commitMessages")}>
          <Skeleton shape="block" height="var(--control-h, 32px)" />
          <Skeleton shape="block" height="var(--control-h, 32px)" />
          <Skeleton shape="block" height="var(--control-h, 32px)" />
        </div>
      </Section>
    );
  }

  const style = styleOf(record);
  const model = record.model?.[0];
  const needsModel = record.mode === "custom" && !model;
  const setStyle = (patch: Partial<CommitStyle>) => doc.set(patch);
  const sectionAction = canEdit ? (
    <ResetLink
      disabled={isStandardStyle(style)}
      onClick={() => { setOwnOpen(false); setStyle({ ...STANDARD }); }}
    />
  ) : undefined;

  if (!canEdit) {
    const customName = model ? models.find((candidate) => candidate.harnessId === model.harnessId
      && candidate.providerID === model.providerID && candidate.modelID === model.modelID)?.name ?? model.modelID : undefined;
    const ruleRow = (label: string, text: string, itemId?: string) => text
      ? <Row label={label} layout="stacked" {...(itemId ? { itemId } : {})}><p className="git-commit-rule-text">{text}</p></Row>
      : <ReadonlyRow label={label} value={tr("gitsettings.commitRuleStandard")} {...(itemId ? { itemId } : {})} />;
    return (
      <Section title={tr("gitsettings.commitMessages")} hint={hint} itemId="git.commitMessages">
        <ReadonlyRow label={tr("gitsettings.commitModel")} value={record.mode === "custom" && customName ? customName : modeLabel(record.mode)} itemId="git.commitMessageModel" />
        {ruleRow(tr("gitsettings.commitTitleRule"), style.titleRule, "git.commitStyle")}
        <ReadonlyRow label={tr("gitsettings.commitDetails")} value={detailsLabel(style.details)} itemId="git.commitDetails" />
        {style.details !== "never" && ruleRow(tr("gitsettings.commitDetailsRule"), style.detailsRule)}
        <ReadonlyRow label={tr("gitsettings.commitHistory")} value={style.matchHistory ? tr("gitsettings.commitOn") : tr("gitsettings.commitOff")} itemId="git.commitHistory" />
        <Example style={style} editable={false} />
      </Section>
    );
  }

  const matched = matchCommitStyle(style);
  // The rule fields stay folded while the built-in rule applies: most Spaces
  // never change it, and two empty boxes would be most of the section.
  const showRules = ownOpen || matched !== "standard";
  const styleValue = ownOpen || !matched ? "own" : matched;

  return (
    <Section title={tr("gitsettings.commitMessages")} hint={hint} itemId="git.commitMessages" {...(sectionAction ? { action: sectionAction } : {})}>
      <Row label={tr("gitsettings.commitModel")} hint={modeHint(record.mode)} itemId="git.commitMessageModel">
        <Select
          label={tr("gitsettings.commitModel")}
          ariaLabel={tr("gitsettings.commitModel")}
          value={record.mode}
          options={[
            { value: "session", label: tr("gitsettings.modeSession") },
            { value: "small", label: tr("gitsettings.modeSmall") },
            { value: "custom", label: tr("gitsettings.modeCustom") },
          ]}
          onChange={(mode) => doc.set(({ model: _previous, ...rest }) => ({
            ...rest,
            mode: mode as CommitRecord["mode"],
            ...(mode === "custom" && lastModel.current ? { model: lastModel.current } : {}),
          }))}
        />
      </Row>
      {record.mode === "custom" && (
        <Row layout="stacked">
          <fieldset className="git-commit-model-picker" aria-label={tr("gitsettings.customModel")}>
            <ModelPicker
              models={models}
              value={model}
              catalogLoading={modelsLoading}
              onPick={(picked) => {
                if (!picked?.harnessId) lastModel.current = undefined;
                const harnessId = picked?.harnessId;
                doc.set(({ model: _previous, ...rest }) => (picked && harnessId ? { ...rest, model: [{ ...picked, harnessId }] } : rest));
              }}
            />
          </fieldset>
          {!modelsLoading && !!modelsError && (
            <ErrorState compact title={tr("gitsettings.loadModelsError")} error={modelsError} onRetry={() => setModelsReload((n) => n + 1)} />
          )}
          {!modelsLoading && !modelsError && models.length === 0 && <p className="git-commit-note ui-meta" role="status">{tr("gitsettings.noModels")}</p>}
          {!modelsLoading && !modelsError && models.length > 0 && needsModel && <p className="git-commit-note ui-meta" role="status">{tr("gitsettings.customModelNeeded")}</p>}
        </Row>
      )}
      <Row label={tr("gitsettings.commitStyle")} hint={tr("gitsettings.commitStyleHint")} itemId="git.commitStyle">
        <Select
          label={tr("gitsettings.commitStyle")}
          ariaLabel={tr("gitsettings.commitStyleMenu")}
          searchable={false}
          value={styleValue}
          options={[
            ...STYLES.map((entry) => ({ value: entry.id, label: entry.label(), detail: entry.example.title })),
            { value: "own", label: tr("gitsettings.commitStyleOwn") },
          ]}
          onChange={(value) => {
            const entry = STYLES.find((candidate) => candidate.id === value);
            setOwnOpen(!entry);
            if (entry) setStyle({ titleRule: entry.title(), detailsRule: entry.details() });
          }}
        />
      </Row>
      {showRules && (
        <Row label={<label htmlFor="git-commit-title-rule">{tr("gitsettings.commitTitleRule")}</label>} hint={tr("gitsettings.commitTitleRuleHint")} layout="stacked">
          <RuleField
            id="git-commit-title-rule"
            {...doc.text("titleRule")}
            placeholder={tr("gitsettings.commitTitleRulePlaceholder")}
          />
        </Row>
      )}
      <Row label={tr("gitsettings.commitDetails")} hint={tr("gitsettings.commitDetailsHint")} itemId="git.commitDetails">
        <Seg
          label={tr("gitsettings.commitDetails")}
          value={style.details}
          options={[
            ["auto", tr("gitsettings.commitDetailsAuto")],
            ["always", tr("gitsettings.commitDetailsAlways")],
            ["never", tr("gitsettings.commitDetailsNever")],
          ]}
          onChange={(details) => setStyle({ details })}
        />
      </Row>
      {showRules && style.details !== "never" && (
        <Row label={<label htmlFor="git-commit-details-rule">{tr("gitsettings.commitDetailsRule")}</label>} hint={tr("gitsettings.commitDetailsRuleHint")} layout="stacked">
          <RuleField
            id="git-commit-details-rule"
            {...doc.text("detailsRule")}
            placeholder={tr("gitsettings.commitDetailsRulePlaceholder")}
          />
        </Row>
      )}
      <Row label={tr("gitsettings.commitHistory")} hint={tr("gitsettings.commitHistoryHint")} itemId="git.commitHistory">
        <Toggle on={style.matchHistory} label={tr("gitsettings.commitHistory")} onChange={(matchHistory) => setStyle({ matchHistory })} />
      </Row>
      <Example style={style} editable />
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
    </Section>
  );
}
