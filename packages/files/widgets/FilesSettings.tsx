import { useEffect, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { ModelDescriptor } from "@polyth/contracts";
import { createApiTransport } from "@polyth/web-sdk";
import { api } from "@polyth/session/web-api";
import ModelPicker from "@polyth/models/model-picker";
import { readHarnessSnapshots } from "@polyth/models/runtime-catalog";
import { useStore } from "../../../apps/web/src/store.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, Textarea } from "../../../apps/web/src/components/ui/index.ts";
import {
  defineSettingsDocument, ErrorState, SettingsConflictNote, useSettingsDocument,
} from "../../../apps/web/src/components/settings/parts.tsx";
import {
  DEFAULT_EXPLAIN_PROMPT,
  DEFAULT_FIX_PROMPT,
  parseModelOverride,
  type InlineAiModelRef,
} from "../src/inlineAiShared.ts";

type InlineAiDraft = { explainPrompt: string; fixPrompt: string; modelOverride: string };

const DEFAULT_DRAFT: InlineAiDraft = {
  explainPrompt: DEFAULT_EXPLAIN_PROMPT,
  fixPrompt: DEFAULT_FIX_PROMPT,
  modelOverride: "",
};

type InlineAiDto = Awaited<ReturnType<typeof api.filesInlineAiSettingsGet>> & { revision?: number };

const inlineAiRecord = (settings: InlineAiDto) => ({
  value: {
    explainPrompt: settings.explainPrompt,
    fixPrompt: settings.fixPrompt,
    modelOverride: settings.modelOverride ?? "",
  },
  revision: settings.revision ?? null,
});

// The prompts are what the model is asked, so typed text leaves with the field.
const inlineAiDocument = defineSettingsDocument<InlineAiDraft>({
  id: "files.inline-ai",
  load: async () => inlineAiRecord(await api.filesInlineAiSettingsGet()),
  save: async (value, expectedRevision) => {
    const next = { ...value, expectedRevision };
    return inlineAiRecord(await api.filesInlineAiSettingsPut(next));
  },
  textCommit: "blur",
  longText: ["explainPrompt", "fixPrompt"],
  labels: () => ({
    explainPrompt: tr("filessettings.explainPrompt"),
    fixPrompt: tr("filessettings.fixPrompt"),
    modelOverride: tr("filessettings.modelOverride"),
  }),
});

/** The stored override keeps its `harness/provider/model` string contract. */
const formatModelOverride = (model: InlineAiModelRef | undefined): string => model
  ? [model.harnessId, model.providerID, model.modelID].filter(Boolean).join("/")
  : "";

const PLACEHOLDERS = ["{{selection}}", "{{path}}", "{{language}}"];

function PromptPlaceholders() {
  return (
    <span className="files-settings-hint ui-meta">
      {tr("filessettings.placeholdersLabel")}{" "}
      {PLACEHOLDERS.map((token, index) => (
        <span key={token}>{index > 0 ? " " : ""}<code>{token}</code></span>
      ))}
    </span>
  );
}

/** Stacked settings field: label and hint above/below a wide control. */
function Field({ id, itemId, label, hint, children }: {
  id: string;
  itemId: string;
  label: string;
  hint: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="files-settings-field" data-settings-item={itemId}>
      <label className="files-settings-label" htmlFor={id}>{label}</label>
      {children}
      {hint}
    </div>
  );
}

type ExternalReadPolicy = { folders: string[]; extensions: string[] };
type ExternalReadState = ExternalReadPolicy & { defaults: ExternalReadPolicy; editable: boolean; revision?: number };
type ExternalReadDraft = { folders: string; extensions: string };

const EXTERNAL_READS_PATH = "/api/files/external-reads";
const externalApi = createApiTransport();

const toDraft = (policy: ExternalReadPolicy): ExternalReadDraft => ({
  folders: policy.folders.join("\n"),
  extensions: policy.extensions.join(", "),
});

const fromDraft = (draft: ExternalReadDraft): ExternalReadPolicy => ({
  folders: draft.folders.split("\n").map((line) => line.trim()).filter(Boolean),
  extensions: draft.extensions.split(/[\s,;]+/).map((part) => part.trim()).filter(Boolean),
});

// The server's rules (src/externalReads.ts, Node-only), so an entry it would
// refuse stays on this device, marked, instead of being sent and put back.
const EXTERNAL_LIMITS = { folders: 32, extensions: 64 };
const EXTENSION_RE = /^[a-z0-9][a-z0-9_+-]{0,15}$/;
const isAbsoluteFolder = (folder: string): boolean => /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(folder) && !folder.includes("\0");

function externalReadProblem(draft: ExternalReadDraft): string | null {
  const { folders, extensions } = fromDraft(draft);
  const folder = folders.find((entry) => !isAbsoluteFolder(entry));
  if (folder !== undefined) return tr("filessettings.externalFolderInvalid", { value: folder });
  const extension = extensions.find((entry) => !EXTENSION_RE.test(entry.toLowerCase().replace(/^\./, "")));
  if (extension !== undefined) return tr("filessettings.externalExtensionInvalid", { value: extension });
  if (new Set(folders).size > EXTERNAL_LIMITS.folders || new Set(extensions).size > EXTERNAL_LIMITS.extensions) {
    return tr("filessettings.externalTooMany", { folders: String(EXTERNAL_LIMITS.folders), extensions: String(EXTERNAL_LIMITS.extensions) });
  }
  return null;
}

// Who may edit and the defaults come with every answer; the policy itself is
// the autosaved document.
let externalFacts: Pick<ExternalReadState, "defaults" | "editable"> | null = null;
const factListeners = new Set<() => void>();
const subscribeFacts = (listener: () => void) => {
  factListeners.add(listener);
  return () => { factListeners.delete(listener); };
};
const readFacts = () => externalFacts;

function externalRecord(state: ExternalReadState) {
  externalFacts = { defaults: state.defaults, editable: state.editable };
  for (const listener of [...factListeners]) listener();
  return { value: toDraft(state), revision: state.revision ?? 0 };
}

/** Which outside files agents' links and the editor may open: a security
 *  boundary, so typed lists leave only with the field and a change made
 *  elsewhere is never merged over without asking. */
const externalReadsDocument = defineSettingsDocument<ExternalReadDraft>({
  id: "files.external-reads",
  load: async () => externalRecord(await externalApi.get<ExternalReadState>(EXTERNAL_READS_PATH)),
  save: async (draft, expectedRevision) => externalRecord(await externalApi.put<ExternalReadState>(EXTERNAL_READS_PATH, {
    ...fromDraft(draft),
    ...(typeof expectedRevision === "number" ? { expectedRevision } : {}),
  })),
  validate: externalReadProblem,
  textCommit: "blur",
  longText: ["folders", "extensions"],
  labels: () => ({
    folders: tr("filessettings.externalFolders"),
    extensions: tr("filessettings.externalExtensions"),
  }),
});

/** Which files outside the project chat images and the editor may open.
 *  Installation-wide, so only the server owner can edit it. */
function ExternalReadSettings() {
  const doc = useSettingsDocument(externalReadsDocument);
  const facts = useSyncExternalStore(subscribeFacts, readFacts, readFacts);
  const draft = doc.value;
  const defaults = facts ? toDraft(facts.defaults) : null;
  const isDefault = !!draft && !!defaults && draft.folders === defaults.folders && draft.extensions === defaults.extensions;
  const editable = facts?.editable === true;
  const locked = !draft || !editable;

  return (
    <section className="settings-section files-settings-external" aria-busy={doc.phase === "loading" || undefined}>
      <header className="settings-section-head">
        <div className="settings-section-copy">
          <h3 className="settings-section-title">{tr("filessettings.externalTitle")}</h3>
          <p className="settings-section-hint ui-meta">{tr("filessettings.externalIntro")}</p>
        </div>
      </header>
      {doc.phase === "error" ? (
        <ErrorState title={tr("filessettings.externalLoadFailed")} error={doc.loadFailure} onRetry={doc.reload} />
      ) : (
        <div className="files-settings-page">
          <Field
            id="files-settings-external-folders"
            itemId="files.external.folders"
            label={tr("filessettings.externalFolders")}
            hint={<span className="files-settings-hint ui-meta">{tr("filessettings.externalFoldersHint")}</span>}
          >
            <Textarea
              id="files-settings-external-folders"
              rows={3}
              spellCheck={false}
              disabled={locked}
              {...doc.text("folders")}
            />
          </Field>
          <Field
            id="files-settings-external-extensions"
            itemId="files.external.extensions"
            label={tr("filessettings.externalExtensions")}
            hint={<span className="files-settings-hint ui-meta">{tr("filessettings.externalExtensionsHint")}</span>}
          >
            <Textarea
              id="files-settings-external-extensions"
              rows={4}
              spellCheck={false}
              disabled={locked}
              {...doc.text("extensions")}
            />
          </Field>
          {facts && !editable ? <p className="files-settings-hint ui-meta">{tr("filessettings.externalOwnerOnly")}</p> : null}
          {doc.invalid ? <p className="form-error" role="alert">{doc.invalid}</p> : null}
          <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
          {editable ? (
            <div className="files-settings-actions">
              <Button size="sm" variant="ghost" disabled={locked || isDefault} onClick={() => defaults && doc.set(defaults)}>
                {tr("filessettings.externalRestoreDefaults")}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

export default function FilesSettings() {
  return (
    <>
      <InlineAiSettings />
      <ExternalReadSettings />
    </>
  );
}

function InlineAiSettings() {
  const doc = useSettingsDocument(inlineAiDocument);
  const draft = doc.value;
  const projectId = useStore((state) => state.activeProjectId);
  const [models, setModels] = useState<ModelDescriptor[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);

  useEffect(() => {
    let live = true;
    setModelsLoading(true);
    void readHarnessSnapshots({ projectId, detail: true })
      .then((rows) => {
        if (live) setModels(rows.flatMap((row) => (row.catalog?.models ?? [])
          .map((model) => ({ ...model, harnessId: model.harnessId ?? row.identity.id }))));
      })
      .catch(() => { if (live) setModels([]); })
      .finally(() => { if (live) setModelsLoading(false); });
    return () => { live = false; };
  }, [projectId]);

  // A first load is the document's own; later visits re-read the record.
  useEffect(() => {
    if (doc.phase === "ready") void inlineAiDocument.load().then(doc.applyRemote, () => {});
  }, []);

  const fieldsDisabled = doc.phase !== "ready";
  const isDefault = draft?.explainPrompt === DEFAULT_DRAFT.explainPrompt
    && draft.fixPrompt === DEFAULT_DRAFT.fixPrompt
    && draft.modelOverride === DEFAULT_DRAFT.modelOverride;
  const model = parseModelOverride(draft?.modelOverride);

  if (doc.phase === "error") {
    return (
      <section className="files-settings-page">
        <ErrorState compact title={tr("filessettings.loadFailed")} error={doc.loadFailure} onRetry={doc.reload} />
      </section>
    );
  }

  return (
    <section className="files-settings-page" aria-busy={fieldsDisabled || undefined}>
      <p className="files-settings-intro ui-meta">{tr("filessettings.intro")}</p>
      <Field
        id="files-settings-explain"
        itemId="files.inline-ai.explain"
        label={tr("filessettings.explainPrompt")}
        hint={<PromptPlaceholders />}
      >
        <Textarea
          id="files-settings-explain"
          rows={4}
          {...doc.text("explainPrompt")}
          disabled={fieldsDisabled}
        />
      </Field>
      <Field
        id="files-settings-fix"
        itemId="files.inline-ai.fix"
        label={tr("filessettings.fixPrompt")}
        hint={<PromptPlaceholders />}
      >
        <Textarea
          id="files-settings-fix"
          rows={4}
          {...doc.text("fixPrompt")}
          disabled={fieldsDisabled}
        />
      </Field>
      <Field
        id="files-settings-model"
        itemId="files.inline-ai.model"
        label={tr("filessettings.modelOverride")}
        hint={<span className="files-settings-hint ui-meta">{tr("filessettings.modelOverrideHint")}</span>}
      >
        <fieldset id="files-settings-model" className="files-settings-model" disabled={fieldsDisabled} aria-label={tr("filessettings.modelOverride")}>
          <ModelPicker
            models={models}
            {...(model ? { value: model } : {})}
            emptyLabel={tr("filessettings.quickModel")}
            catalogLoading={modelsLoading}
            onPick={(next) => doc.set({ modelOverride: formatModelOverride(next) })}
            triggerStyle="field"
          />
        </fieldset>
      </Field>
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
      <div className="files-settings-actions">
        <Button size="sm" variant="ghost" disabled={fieldsDisabled || isDefault} onClick={() => doc.set(DEFAULT_DRAFT)}>
          {tr("filessettings.resetDefaults")}
        </Button>
      </div>
    </section>
  );
}
