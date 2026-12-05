import { useEffect } from "react";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import { Select, Switch } from "../../../apps/web/src/components/ui/index.ts";
import {
  defineSettingsDocument,
  ErrorState,
  NumberField,
  SettingsConflictNote,
  useSettingsDocument,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { tr as hostText } from "../../../apps/web/src/i18n/index.ts";
import {
  normalizeAssistSettings,
  rememberAssistSettings,
  type AssistSettings,
  type AssistSettingsAnswer,
  type RecapLength,
  type SuggestionPriority,
} from "./assistSettings.ts";

const api = createApiTransport();
const SETTINGS_PATH = "/api/settings/assist";

function assistRecord(answer: AssistSettingsAnswer) {
  rememberAssistSettings(answer);
  return { value: normalizeAssistSettings(answer), revision: answer.revision ?? 0 };
}

const assistDocument = defineSettingsDocument<AssistSettings>({
  id: "recap.assist",
  load: async () => assistRecord(await api.get<AssistSettingsAnswer>(SETTINGS_PATH)),
  save: async (value, expectedRevision) => assistRecord(await api.put<AssistSettingsAnswer>(SETTINGS_PATH, {
    ...value,
    ...(typeof expectedRevision === "number" ? { expectedRevision } : {}),
  })),
  labels: () => ({
    idleSeconds: hostText("settings.pages.quietTime"),
    suggestNextPrompt: hostText("settings.pages.suggestNextPrompt"),
    suggestionPriority: hostText("settings.pages.suggestionPriority"),
    showCallouts: hostText("callouts.title"),
    showRecap: hostText("settings.pages.showRecap"),
    recapLength: hostText("settings.pages.recapLength"),
  }),
});

export default function RecapSettings({ host }: { host: WebPackageHost }) {
  const tr = host.ui.locale.translate;
  const doc = useSettingsDocument(assistDocument);
  const settings = doc.value;
  const patch = (change: Partial<AssistSettings>) => doc.set(change);

  // The document loads once; reopening the page picks up a change made elsewhere.
  useEffect(() => {
    if (doc.phase === "ready") void assistDocument.load().then(doc.applyRemote, () => {});
  }, []);

  if (doc.phase === "error") {
    return (
      <section className="recap-settings">
        <ErrorState error={doc.loadFailure} onRetry={doc.reload} />
      </section>
    );
  }

  const priority: SuggestionPriority = settings?.suggestionPriority === "assist" ? "assist" : "harness";
  const priorityOptions = [
    { value: "harness", label: tr("settings.pages.suggestionPriorityHarness") },
    { value: "assist", label: tr("settings.pages.suggestionPriorityAssist") },
  ];
  const recapOn = settings?.showRecap !== false;
  const length: RecapLength = settings?.recapLength ?? "medium";
  const lengthOptions: { value: RecapLength; label: string }[] = [
    { value: "short", label: tr("settings.pages.recapLengthShort") },
    { value: "medium", label: tr("settings.pages.recapLengthMedium") },
    { value: "detailed", label: tr("settings.pages.recapLengthDetailed") },
  ];

  return (
    <section className="recap-settings">
      <header className="recap-settings-head">
        <h2>{tr("settings.pages.callouts")}</h2>
        <p>{tr("settings.pages.calloutsHint")}</p>
      </header>
      <div className="recap-setting-row" data-autosave-row>
        <div>
          <strong id="recap-show-callouts">{tr("callouts.title")}</strong>
          <span className="recap-setting-hint">{tr("settings.pages.showCalloutsHint")}</span>
        </div>
        <Switch
          checked={settings?.showCallouts === true}
          disabled={!settings}
          labelledBy="recap-show-callouts"
          onChange={(showCallouts: boolean) => patch({ showCallouts })}
        />
      </div>
      <header className="recap-settings-head">
        <h2>{tr("settings.pages.nextPrompt")}</h2>
      </header>
      <div className="recap-setting-row" data-autosave-row>
        <div>
          <strong id="recap-suggest-next-prompt">{tr("settings.pages.suggestNextPrompt")}</strong>
          <span className="recap-setting-hint">{tr("settings.pages.suggestNextPromptHint")}</span>
        </div>
        <Switch
          checked={settings?.suggestNextPrompt !== false}
          disabled={!settings}
          labelledBy="recap-suggest-next-prompt"
          onChange={(suggestNextPrompt: boolean) => patch({ suggestNextPrompt })}
        />
      </div>
      <div className="recap-setting-row recap-setting-row-control" data-autosave-row>
        <div>
          <strong>{tr("settings.pages.suggestionPriority")}</strong>
          <span className="recap-setting-hint">{tr("settings.pages.suggestionPriorityHint")}</span>
        </div>
        <div className="recap-setting-control recap-setting-choice">
          <Select
            ariaLabel={tr("settings.pages.suggestionPriority")}
            label={priorityOptions.find((option) => option.value === priority)!.label}
            value={priority}
            options={priorityOptions}
            disabled={!settings}
            onChange={(value: string) => patch({ suggestionPriority: value === "assist" ? "assist" : "harness" })}
          />
        </div>
      </div>
      <header className="recap-settings-head">
        <h2>{tr("assiststrip.recap")}</h2>
        <p>{tr("settings.pages.afterASessionGoesQuietTheSmall")}</p>
      </header>
      <div className="recap-setting-row" data-autosave-row>
        <div>
          <strong id="recap-show-recap">{tr("settings.pages.showRecap")}</strong>
          <span className="recap-setting-hint">{tr("settings.pages.showRecapHint")}</span>
        </div>
        <Switch
          checked={recapOn}
          disabled={!settings}
          labelledBy="recap-show-recap"
          onChange={(showRecap: boolean) => patch({ showRecap })}
        />
      </div>
      {recapOn ? (
      <>
      <div className="recap-setting-row recap-setting-row-control" data-autosave-row>
        <div>
          <strong>{tr("settings.pages.recapLength")}</strong>
        </div>
        <div className="recap-setting-control recap-setting-choice">
          <Select
            ariaLabel={tr("settings.pages.recapLength")}
            label={lengthOptions.find((option) => option.value === length)!.label}
            value={length}
            options={lengthOptions}
            disabled={!settings}
            onChange={(value: string) => patch({ recapLength: value === "short" || value === "detailed" ? value : "medium" })}
          />
        </div>
      </div>
      <div className="recap-setting-row recap-setting-row-control" data-autosave-row>
        <div>
          <strong>{tr("settings.pages.quietTime")}</strong>
          <span className="recap-setting-hint">{tr("settings.pages.secondsOfInactivityAfterAReplyBefore")}</span>
        </div>
        <div className="recap-setting-control recap-setting-choice">
          <NumberField
            label={tr("settings.pages.quietTime")}
            unit={tr("settings.pages.s")}
            value={settings?.idleSeconds ?? 120}
            min={10}
            max={3600}
            disabled={!settings}
            onCommit={(idleSeconds) => patch({ idleSeconds })}
          />
        </div>
      </div>
      </>
      ) : null}
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
    </section>
  );
}
