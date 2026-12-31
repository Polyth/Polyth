import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { rootProjects, type HarnessSelection, type ModelRef } from "@polyth/contracts";
import ModelPicker from "@polyth/models/model-picker";
import { useOtherHarnessModels, useRuntimeCatalog } from "@polyth/models/runtime-catalog";
import {
  DEFAULT_CUSTOM_TITLE_SETTINGS,
  customTitleRulesFor,
  parseCustomTitleSettings,
  type CustomTitleRules,
  type CustomTitleSettings,
} from "@polyth/custom-titles/settings";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import ProjectGlyph from "../../../apps/web/src/components/ProjectGlyph.tsx";
import {
  AdvancedSettings, defineSettingsDocument, DisclosureRow, EmptyState, ErrorState, FormField, ItemList, PageHead,
  Row, Section, SettingsConflictNote, Toggle, useSettingsDocument,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { useStore } from "../../../apps/web/src/store.ts";
import { customTitlesStrings } from "./strings.ts";

interface SettingsSnapshot {
  revision: number;
  settings: CustomTitleSettings;
}

const api = createApiTransport();

const confirmed = (result: SettingsSnapshot) => ({
  revision: result.revision,
  value: parseCustomTitleSettings(result.settings),
});

/** The locale the page last rendered in, for the conflict prompt's names. */
let pageLocale = "en";

// Style and extra rules are instructions the title generator reads, so typed
// text leaves with the field, never mid-sentence.
const settingsDocument = defineSettingsDocument<CustomTitleSettings>({
  id: "custom-titles.settings",
  load: async () => confirmed(await api.get<SettingsSnapshot>("/api/custom-titles/settings")),
  save: async (settings, expectedRevision) => confirmed(await api.put<SettingsSnapshot>(
    "/api/custom-titles/settings",
    { settings, expectedRevision },
  )),
  textCommit: "blur",
  longText: ["style", "rules", "projectRules"],
  labels: () => {
    const copy = customTitlesStrings(pageLocale);
    return {
      mode: copy.itemModeLabel,
      generator: copy.modelLabel,
      language: copy.languageLabel,
      style: copy.styleLabel,
      rules: copy.rulesLabel,
      projectRules: copy.projectsTitle,
    };
  },
});

// The generator's default is not a concrete catalog row: the runtime picks the
// fastest available free OpenCode text model per title. It is the picker's
// leading empty row, the same way "Auto" works in the composer's siblings.
// A product/brand label, identical in every locale.
const FREE_MODEL_LABEL = customTitlesStrings("en").modelFree;

// Stored as free text the generator reads as an instruction; "auto" follows
// each request. A custom value saved earlier stays selectable.
const LANGUAGES = [
  "English", "Ukrainian", "German", "French", "Spanish", "Italian", "Portuguese",
  "Polish", "Bulgarian", "Arabic", "Chinese", "Japanese", "Korean",
];
/** Stored title-language names map to codes so each row is labelled in the UI
 *  locale while the saved free-text value stays what the generator reads. */
const LANGUAGE_CODES: Readonly<Record<string, string>> = {
  English: "en", Ukrainian: "uk", German: "de", French: "fr", Spanish: "es",
  Italian: "it", Portuguese: "pt", Polish: "pl", Bulgarian: "bg", Arabic: "ar",
  Chinese: "zh", Japanese: "ja", Korean: "ko",
};
const languageLabel = (name: string, locale: string): string => {
  const code = LANGUAGE_CODES[name];
  if (!code) return name;
  try {
    return new Intl.DisplayNames([locale], { type: "language" }).of(code) ?? name;
  } catch {
    return name;
  }
};

export default function CustomTitlesSettingsPage({ host }: { host: WebPackageHost }) {
  const locale = host.ui.locale.get();
  const copy = customTitlesStrings(locale);
  pageLocale = locale;
  const doc = useSettingsDocument(settingsDocument);
  const draft = doc.value;
  /** Harness the picker is browsing. Null follows the saved generator route. */
  const [pickerHarness, setPickerHarness] = useState<HarnessSelection | null>(null);
  /** The project row opened in the Projects list; one at a time. */
  const [openProject, setOpenProject] = useState<string | null>(null);
  const projectId = useSyncExternalStore(
    host.store.subscribe,
    () => host.store.getSnapshot().activeProjectId,
    () => host.store.getSnapshot().activeProjectId,
  );
  const globalModels = useStore((state) => state.models);
  const globalAgents = useStore((state) => state.agents);
  const projects = useStore((state) => state.projectRegistry.projects);
  const spaceId = projects.find((project) => project.id === projectId)?.spaceId;
  // Projects of this Space that can have their own rules. A private room
  // follows its parent project, so it is not listed on its own.
  const spaceProjects = useMemo(
    () => rootProjects(projects)
      .filter((project) => !spaceId || !project.spaceId || project.spaceId === spaceId)
      .slice()
      .sort((left, right) => left.name.localeCompare(right.name, locale)),
    [projects, spaceId, locale],
  );
  const storedHarnessId = draft?.generator.kind === "custom" ? draft.generator.harnessId : undefined;
  const pickerHarnessId = pickerHarness?.mode === "pinned" ? pickerHarness.harnessId : storedHarnessId;
  // The composer's own catalog source, so the settings picker offers the same
  // harness tabs, provider groups, favorites and cross-harness search.
  const routeCatalog = useRuntimeCatalog(null, globalModels, globalAgents, {
    ...(projectId ? { projectId } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(pickerHarnessId ? { harnessId: pickerHarnessId } : {}),
  });
  const catalogHarnessId = pickerHarnessId ?? routeCatalog.harnessId;
  const models = useMemo(
    () => catalogHarnessId
      ? routeCatalog.models.filter((model) => !model.harnessId || model.harnessId === catalogHarnessId)
      : routeCatalog.models,
    [routeCatalog.models, catalogHarnessId],
  );
  const otherHarnessModels = useOtherHarnessModels({
    ...(projectId ? { projectId } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(catalogHarnessId ? { excludeHarnessId: catalogHarnessId } : {}),
  });

  // A first load is the document's own; later visits re-read the record.
  useEffect(() => {
    if (doc.phase === "ready") void settingsDocument.load().then(doc.applyRemote, () => {});
  }, []);

  const selectedModel = useMemo<ModelRef & { harnessId?: string } | undefined>(() => {
    if (draft?.generator.kind !== "custom") return undefined;
    return {
      harnessId: draft.generator.harnessId,
      providerID: draft.generator.providerID,
      modelID: draft.generator.modelID,
    };
  }, [draft]);

  const update = (patch: Partial<CustomTitleSettings>) => doc.set(patch);

  /** Edits one project's own rules; they must already exist. */
  const updateProjectRules = (id: string, patch: Partial<CustomTitleRules>, typing: boolean) => {
    doc.set((current) => {
      const own = Object.hasOwn(current.projectRules, id) ? current.projectRules[id] : undefined;
      if (!own) return current;
      return { ...current, projectRules: { ...current.projectRules, [id]: { ...own, ...patch } } };
    }, { typing });
  };

  /** Starts a project's own rules from the shared ones, so nothing changes until edited. */
  const giveOwnRules = (id: string) => {
    doc.set((current) => (
      { ...current, projectRules: { ...current.projectRules, [id]: customTitleRulesFor(current, undefined) } }));
  };

  const dropOwnRules = (id: string) => {
    doc.set((current) => {
      const { [id]: _dropped, ...rest } = current.projectRules;
      return { ...current, projectRules: rest };
    });
  };

  const onPickModel = (model?: ModelRef & { harnessId?: string }) => {
    // The picker's leading row clears back to the free default; any concrete
    // model (including one found in another harness) pins its own route.
    setPickerHarness(null);
    if (!model) {
      update({ generator: { kind: "opencode-free" } });
      return;
    }
    update({
      generator: {
        kind: "custom",
        harnessId: model.harnessId ?? catalogHarnessId ?? "opencode",
        providerID: model.providerID,
        modelID: model.modelID,
      },
    });
  };

  const harnessSelection: HarnessSelection = pickerHarness
    ?? (storedHarnessId ? { mode: "pinned", harnessId: storedHarnessId } : { mode: "auto" });

  const { Select, TextInput, Textarea } = host.ui.components;
  if (doc.phase === "error") {
    return (
      <section className="custom-titles-settings">
        <PageHead blurb={copy.pageBlurb} />
        <ErrorState title={copy.unavailableTitle} error={doc.loadFailure} onRetry={doc.reload} />
      </section>
    );
  }
  if (!draft) {
    return (
      <section className="custom-titles-settings">
        <PageHead blurb={copy.pageBlurb} />
        <EmptyState title={copy.loading} busy />
      </section>
    );
  }

  const shared: CustomTitleRules = customTitleRulesFor(draft, undefined);
  const ownRulesOf = (id: string): CustomTitleRules | undefined =>
    Object.hasOwn(draft.projectRules, id) ? draft.projectRules[id] : undefined;

  /** Input props for one text rule: the shared one, or a project's own. */
  const textField = (key: "style" | "rules", rules: CustomTitleRules, projectId: string | undefined) => {
    if (projectId === undefined) return doc.text(key);
    return {
      value: rules[key],
      onChange: (event: { target: { value: string } }) =>
        updateProjectRules(projectId, { [key]: event.target.value }, true),
      onFocus: () => doc.hold("projectRules"),
      onBlur: () => doc.release("projectRules"),
    };
  };

  /** Language, tone and extra rules: the same three fields for every project
   *  and for one project's own rules. `projectId` names the own rules edited;
   *  without it the shared ones are. */
  const languageField = (rules: CustomTitleRules, disabled: boolean, projectId?: string) => {
    const language = rules.language.trim() || "auto";
    const languageOptions = [
      { value: "auto", label: copy.languageAuto },
      ...LANGUAGES.map((name) => ({ value: name, label: languageLabel(name, locale) })),
      ...(language !== "auto" && !LANGUAGES.includes(language) ? [{ value: language, label: language }] : []),
    ];
    return (
      <Row label={copy.languageLabel} hint={copy.languageHint}>
        <Select
          label={copy.languageLabel}
          ariaLabel={copy.languageAria}
          value={language}
          disabled={disabled}
          options={languageOptions}
          onChange={(value: unknown) => {
            const patch = { language: String(value) };
            if (projectId === undefined) update(patch);
            else updateProjectRules(projectId, patch, false);
          }}
        />
      </Row>
    );
  };

  const styleField = (rules: CustomTitleRules, disabled: boolean, projectId?: string) => (
    <FormField label={copy.styleLabel} hint={copy.styleHint}>
      <TextInput
        {...textField("style", rules, projectId)}
        disabled={disabled}
        maxLength={240}
        placeholder={DEFAULT_CUSTOM_TITLE_SETTINGS.style}
      />
    </FormField>
  );

  const rulesField = (rules: CustomTitleRules, disabled: boolean, projectId?: string) => (
    <FormField label={copy.rulesLabel} hint={copy.rulesHint} optional>
      <Textarea
        {...textField("rules", rules, projectId)}
        disabled={disabled}
        maxLength={2_000}
        rows={3}
        placeholder={copy.rulesPlaceholder}
      />
    </FormField>
  );

  /** Language, tone and extra rules for one project's own rules. */
  const rulesFields = (rules: CustomTitleRules, disabled: boolean, projectId?: string) => (
    <>
      {languageField(rules, disabled, projectId)}
      {styleField(rules, disabled, projectId)}
      {rulesField(rules, disabled, projectId)}
    </>
  );

  return (
    <section className="custom-titles-settings">
      <PageHead blurb={copy.pageBlurb} />
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />

      <Section title={copy.sectionNaming}>
        <Row
          label={copy.itemModeLabel}
          hint={copy.modeHint}
          itemId="custom-titles.mode"
        >
          <Select
            label={copy.itemModeLabel}
            ariaLabel={copy.itemModeLabel}
            value={draft.mode}
            options={[
              { value: "fallback", label: copy.modeFallback },
              { value: "always", label: copy.modeAlways },
            ]}
            onChange={(value: unknown) => update({ mode: String(value) as CustomTitleSettings["mode"] })}
          />
        </Row>

        <Row
          label={copy.draftTitlesLabel}
          hint={copy.draftTitlesHint}
          itemId="custom-titles.drafts"
        >
          <Toggle
            on={draft.draftTitles}
            label={copy.draftTitlesLabel}
            onChange={(checked: boolean) => update({ draftTitles: checked })}
          />
        </Row>

        <Row
          label={copy.modelLabel}
          hint={copy.modelHint}
          itemId="custom-titles.model"
        >
          <div className="custom-titles-settings__controls">
            <ModelPicker
              models={models}
              {...(catalogHarnessId ? { harnessId: catalogHarnessId } : {})}
              {...(selectedModel ? { value: selectedModel } : {})}
              emptyLabel={FREE_MODEL_LABEL}
              direction="down"
              catalogLoading={routeCatalog.discovery.state === "pending"}
              otherHarnesses={otherHarnessModels}
              header={<host.ui.Slot
                slot="modelPicker.header"
                context={{
                  ...(spaceId ? { spaceId } : {}),
                  ...(projectId ? { projectId } : {}),
                  harnessSelection,
                  ...(catalogHarnessId ? { resolvedHarnessId: catalogHarnessId } : {}),
                  pendingHarnessSelection: harnessSelection,
                  onSelectHarness: (selection: HarnessSelection) => setPickerHarness(selection),
                }}
              />}
              onPick={onPickModel}
              triggerStyle="field"
            />
            {models.length === 0 && routeCatalog.discovery.state !== "pending" ? (
              <span className="custom-titles-settings__hint ui-meta">{copy.modelEmpty}</span>
            ) : null}
          </div>
        </Row>
      </Section>

      <Section title={copy.sectionStyle} hint={copy.styleSectionHint} itemId="custom-titles.rules">
        {languageField(shared, false)}
        {styleField(shared, false)}
      </Section>

      <AdvancedSettings labels={spaceProjects.length > 0 ? [copy.rulesLabel, copy.projectsTitle] : [copy.rulesLabel]} items={["custom-titles.projects"]}>
        {rulesField(shared, false)}
        {spaceProjects.length > 0 ? (
          <Section title={copy.projectsTitle} hint={copy.projectsHint} itemId="custom-titles.projects">
            <ItemList label={copy.projectsTitle} className="custom-titles-settings__projects">
              {spaceProjects.map((project) => {
                const own = ownRulesOf(project.id);
                return (
                  <DisclosureRow
                    key={project.id}
                    rowId={`custom-titles-project-${project.id}`}
                    open={openProject === project.id}
                    onToggle={() => setOpenProject((current) => current === project.id ? null : project.id)}
                    label={(
                      <span className="custom-titles-settings__project">
                        <ProjectGlyph project={project} />
                        <span className="custom-titles-settings__project-name ui-ellipsis">{project.name}</span>
                      </span>
                    )}
                    value={own ? copy.projectValueOwn : copy.projectValueShared}
                  >
                    <Row label={copy.projectOwnLabel} hint={copy.projectOwnHint}>
                      <Toggle
                        on={own !== undefined}
                        label={copy.projectOwnLabel}
                        onChange={(on) => on ? giveOwnRules(project.id) : dropOwnRules(project.id)}
                      />
                    </Row>
                    {/* Without its own rules a project shows the shared ones it uses, read-only. */}
                    {rulesFields(own ?? shared, !own, own ? project.id : undefined)}
                  </DisclosureRow>
                );
              })}
            </ItemList>
          </Section>
        ) : null}
      </AdvancedSettings>
    </section>
  );
}
