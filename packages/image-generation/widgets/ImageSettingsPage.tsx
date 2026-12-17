import { useEffect, useState, useSyncExternalStore } from "react";
import { api as sessionApi } from "@polyth/session/web-api";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import {
  parseImageSettingsSnapshot,
  type ImageModelOptionDto,
  type ImageSettingsSnapshot,
} from "@polyth/image-generation/client";
import { sameImageModel, type ImageSettings } from "@polyth/image-generation/settings";
import {
  defineSettingsDocument,
  EmptyState,
  ErrorState,
  PageHead,
  Row,
  Section,
  SettingsConflictNote,
  Toggle,
  useSettingsDocument,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { Notice } from "../../../apps/web/src/components/ui/index.ts";
import { imageCopy } from "./copy.ts";

const ROUTE = "/api/image-generation/settings";
const api = createApiTransport();

// The record autosaves; the model list and role follow the newest answer.
let latest: ImageSettingsSnapshot | null = null;
const latestListeners = new Set<() => void>();
const subscribeLatest = (listener: () => void) => {
  latestListeners.add(listener);
  return () => { latestListeners.delete(listener); };
};
const readLatest = () => latest;

function adopt(raw: unknown): ImageSettingsSnapshot {
  const result = parseImageSettingsSnapshot(raw);
  if (!latest || result.revision >= latest.revision) {
    latest = result;
    for (const listener of [...latestListeners]) listener();
  }
  return result;
}

let currentLocale: () => string = () => "en";

export const imageSettingsSpec = defineSettingsDocument<ImageSettings>({
  id: "image-generation.settings",
  load: async () => {
    const result = adopt(await api.get<unknown>(ROUTE));
    return { value: result.settings, revision: result.revision };
  },
  save: async (settings, expectedRevision) => {
    const result = adopt(await api.put<unknown>(ROUTE, { settings, expectedRevision }));
    return { value: result.settings, revision: result.revision };
  },
  labels: () => {
    const copy = imageCopy(currentLocale());
    return { enabled: copy.enabled, model: copy.model };
  },
});

/** An unambiguous select value: ids may contain any character. */
const encode = (model: { harnessId: string; providerID: string; modelID: string }): string =>
  JSON.stringify([model.harnessId, model.providerID, model.modelID]);
const decode = (value: string): { harnessId: string; providerID: string; modelID: string } | undefined => {
  try {
    const parts: unknown = JSON.parse(value);
    if (Array.isArray(parts) && parts.length === 3 && parts.every((part) => typeof part === "string")) {
      return { harnessId: parts[0] as string, providerID: parts[1] as string, modelID: parts[2] as string };
    }
  } catch { /* not ours */ }
  return undefined;
};
const labelOf = (model: ImageModelOptionDto) => `${model.providerName ?? model.providerID} · ${model.name}`;

/** Models the viewer may see; unknown (null) until the catalog answers. */
function useVisibleModelKeys(): Set<string> | null {
  const [keys, setKeys] = useState<Set<string> | null>(null);
  useEffect(() => {
    let live = true;
    sessionApi.listModels().then((models) => {
      if (live) setKeys(new Set(models.map((model) => encode({ harnessId: model.harnessId ?? "opencode", providerID: model.providerID, modelID: model.modelID }))));
    }, () => {});
    return () => { live = false; };
  }, []);
  return keys;
}

export default function ImageSettingsPage({ host }: { host: WebPackageHost }) {
  const copy = imageCopy(host.ui.locale.get());
  currentLocale = () => host.ui.locale.get();
  const doc = useSettingsDocument(imageSettingsSpec);
  const snapshot = useSyncExternalStore(subscribeLatest, readLatest, readLatest);
  const visible = useVisibleModelKeys();

  // A revisit keeps the loaded record, so re-read it: providers may have
  // been connected since and another admin may have changed a value.
  useEffect(() => {
    if (doc.phase !== "ready") return;
    void api.get<unknown>(ROUTE).then((raw) => {
      const result = adopt(raw);
      doc.applyRemote({ value: result.settings, revision: result.revision });
    }).catch(() => {});
  }, []);

  const draft = doc.value;
  const { Select } = host.ui.components;

  if (doc.phase === "error") {
    return <ErrorState title={copy.loadFailed} error={doc.loadFailure} onRetry={doc.reload} />;
  }
  if (!snapshot || !draft) {
    return <EmptyState busy title={copy.loading} />;
  }

  const locked = !snapshot.canEdit;
  const saved = draft.model;
  const options = snapshot.models.filter((model) =>
    visible === null || visible.has(encode(model)) || sameImageModel(model, saved));
  const savedOption = saved ? snapshot.models.find((model) => sameImageModel(model, saved)) : undefined;
  const savedGone = Boolean(saved) && !savedOption;
  const savedLabel = savedOption ? labelOf(savedOption) : saved ? `${saved.providerID} · ${saved.modelID}` : "";
  const nothingToPick = snapshot.models.length === 0;

  return (
    <div className="pkg-image-generation-settings">
      <PageHead title={copy.title} />
      {locked ? <Notice tone="info">{copy.adminOnly}</Notice> : null}

      <Section title={copy.section}>
        <Row label={copy.enabled} hint={copy.enabledDescription} itemId="image-generation.enabled">
          <Toggle on={draft.enabled} label={copy.enabled} disabled={locked} onChange={(checked) => doc.set({ enabled: checked })} />
        </Row>
        {nothingToPick ? null : (
          <Row label={copy.model} hint={copy.modelHint} itemId="image-generation.model" disabled={!draft.enabled}>
            <Select
              label={copy.model}
              ariaLabel={copy.model}
              placeholder={copy.modelPlaceholder}
              value={saved && !savedGone ? encode(saved) : ""}
              disabled={locked || !draft.enabled}
              options={options.map((model) => ({ value: encode(model), label: labelOf(model) }))}
              onChange={(value: unknown) => {
                const choice = decode(String(value));
                if (choice) doc.set({ model: choice });
              }}
            />
          </Row>
        )}
      </Section>

      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />

      {draft.enabled && !saved && !nothingToPick ? <Notice tone="info">{copy.chooseToFinish}</Notice> : null}
      {savedGone && !nothingToPick ? <Notice tone="warning">{copy.modelUnavailable.replace("{model}", savedLabel)}</Notice> : null}
      {nothingToPick ? (
        <EmptyState
          compact
          icon="image"
          title={copy.noModelsTitle}
          body={copy.noModelsBody}
          action={{ label: copy.openProviders, onClick: () => host.navigation.openSettingsPage("harnesses", { itemId: "opencode", sectionId: "providers-models" }) }}
        />
      ) : null}
      {nothingToPick && savedGone ? <Notice tone="warning">{copy.modelUnavailable.replace("{model}", savedLabel)}</Notice> : null}
    </div>
  );
}
