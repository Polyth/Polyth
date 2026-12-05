import { createElement } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import { createApiTransport } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  defineSettingsDocument, EmptyState, ErrorState, PageHead, Row, Section, SettingsConflictNote, useSettingsDocument,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { AUTO_KEEP_WARM_DEFAULT_MINUTES, AUTO_KEEP_WARM_OPTIONS } from "../src/autoPolicy.ts";
import { parseKeepWarmSettings, type KeepWarmSettings } from "../src/settings.ts";
import { periodLabel } from "./KeepWarmCard.tsx";

interface SettingsSnapshot { revision: number; settings: KeepWarmSettings }

const api = createApiTransport();

const confirmed = (result: SettingsSnapshot) => ({ revision: result.revision, value: parseKeepWarmSettings(result.settings) });

const settingsDocument = defineSettingsDocument<KeepWarmSettings>({
  id: "keep-warm.settings",
  load: async () => confirmed(await api.get<SettingsSnapshot>("/api/keep-warm/settings")),
  save: async (settings, expectedRevision) => confirmed(await api.put<SettingsSnapshot>(
    "/api/keep-warm/settings",
    { settings, expectedRevision },
  )),
  labels: () => ({ autoMinutes: tr("keepWarm.autoLabel") }),
});

const optionLabel = (minutes: number): string => {
  if (minutes === 0) return tr("keepWarm.optionOff");
  const label = periodLabel(minutes);
  return minutes === AUTO_KEEP_WARM_DEFAULT_MINUTES ? `${label} (${tr("keepWarm.recommended")})` : label;
};

export default function KeepWarmSettingsPage({ host }: { host: WebPackageHost }) {
  const doc = useSettingsDocument(settingsDocument);
  const draft = doc.value;
  const { Select } = host.ui.components;
  const head = createElement(PageHead, { blurb: tr("keepWarm.pageBlurb") });
  if (doc.phase === "error") {
    return (
      <section className="keep-warm-settings">
        {head}
        <ErrorState title={tr("keepWarm.loadFailed")} error={doc.loadFailure} onRetry={doc.reload} />
      </section>
    );
  }
  if (!draft) {
    return (
      <section className="keep-warm-settings">
        {head}
        <EmptyState title={tr("keepWarm.loading")} busy />
      </section>
    );
  }
  return (
    <section className="keep-warm-settings">
      {head}
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
      <Section title={tr("keepWarm.label")}>
        <Row label={tr("keepWarm.autoLabel")} hint={tr("keepWarm.autoHint")} itemId="keep-warm.auto">
          <Select
            label={tr("keepWarm.autoLabel")}
            ariaLabel={tr("keepWarm.autoLabel")}
            value={String(draft.autoMinutes)}
            options={AUTO_KEEP_WARM_OPTIONS.map((minutes) => ({ value: String(minutes), label: optionLabel(minutes) }))}
            onChange={(value: unknown) => doc.set({ autoMinutes: Number(value) })}
          />
        </Row>
      </Section>
    </section>
  );
}
