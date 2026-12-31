import { useEffect } from "react";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import { Select } from "../../../apps/web/src/components/ui/index.ts";
import {
  AdvancedSettings,
  defineSettingsDocument,
  ErrorState,
  NumberField,
  Row,
  Section,
  SettingsConflictNote,
  Toggle,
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
      <Section title={tr("settings.pages.callouts")} hint={tr("settings.pages.calloutsHint")}>
        <Row label={tr("callouts.title")} hint={tr("settings.pages.showCalloutsHint")}>
          <Toggle
            on={settings?.showCallouts === true}
            disabled={!settings}
            label={tr("callouts.title")}
            onChange={(showCallouts: boolean) => patch({ showCallouts })}
          />
        </Row>
      </Section>
      <Section title={tr("settings.pages.nextPrompt")}>
        <Row label={tr("settings.pages.suggestNextPrompt")} hint={tr("settings.pages.suggestNextPromptHint")}>
          <Toggle
            on={settings?.suggestNextPrompt !== false}
            disabled={!settings}
            label={tr("settings.pages.suggestNextPrompt")}
            onChange={(suggestNextPrompt: boolean) => patch({ suggestNextPrompt })}
          />
        </Row>
      </Section>
      <Section title={tr("assiststrip.recap")} hint={tr("settings.pages.afterASessionGoesQuietTheSmall")}>
        <Row label={tr("settings.pages.showRecap")} hint={tr("settings.pages.showRecapHint")}>
          <Toggle
            on={recapOn}
            disabled={!settings}
            label={tr("settings.pages.showRecap")}
            onChange={(showRecap: boolean) => patch({ showRecap })}
          />
        </Row>
        {recapOn ? (
          <Row label={tr("settings.pages.recapLength")}>
            <Select
              ariaLabel={tr("settings.pages.recapLength")}
              label={lengthOptions.find((option) => option.value === length)!.label}
              value={length}
              options={lengthOptions}
              disabled={!settings}
              onChange={(value: string) => patch({ recapLength: value === "short" || value === "detailed" ? value : "medium" })}
            />
          </Row>
        ) : null}
      </Section>
      <AdvancedSettings labels={[tr("settings.pages.suggestionPriority"), tr("settings.pages.quietTime")]}>
        <Row label={tr("settings.pages.suggestionPriority")} hint={tr("settings.pages.suggestionPriorityHint")}>
          <Select
            ariaLabel={tr("settings.pages.suggestionPriority")}
            label={priorityOptions.find((option) => option.value === priority)!.label}
            value={priority}
            options={priorityOptions}
            disabled={!settings}
            onChange={(value: string) => patch({ suggestionPriority: value === "assist" ? "assist" : "harness" })}
          />
        </Row>
        {recapOn ? (
          <Row label={tr("settings.pages.quietTime")} hint={tr("settings.pages.secondsOfInactivityAfterAReplyBefore")}>
            <NumberField
              label={tr("settings.pages.quietTime")}
              unit={tr("settings.pages.s")}
              value={settings?.idleSeconds ?? 120}
              min={10}
              max={3600}
              disabled={!settings}
              onCommit={(idleSeconds) => patch({ idleSeconds })}
            />
          </Row>
        ) : null}
      </AdvancedSettings>
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
    </section>
  );
}
