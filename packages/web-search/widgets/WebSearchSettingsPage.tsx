import { useEffect, useState, useSyncExternalStore } from "react";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import {
  parseWebSearchSettingsSnapshot,
  type WebSearchSettingsSnapshot,
} from "@polyth/web-search/client";
import {
  WEB_SEARCH_REGIONS,
  type WebSearchSafeSearch,
  type WebSearchSettings,
} from "@polyth/web-search/settings";
import {
  defineSettingsDocument,
  AdvancedSettings,
  EmptyState,
  ErrorState,
  PageHead,
  Row,
  Section,
  Seg,
  SettingsConflictNote,
  Toggle,
  useSettingsDocument,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { Badge, Notice } from "../../../apps/web/src/components/ui/index.ts";
import { webSearchCopy, type WebSearchCopy } from "./copy.ts";

type WebSearchRegion = (typeof WEB_SEARCH_REGIONS)[number];

// Region codes are "<country>-<language>" ("uk" is the United Kingdom). Names
// come from the browser in the reader's language; the language is added only
// for countries offered in more than one ("Canada (French)").
function regionLabel(region: WebSearchRegion, locale: string, worldwide: string): string {
  if (region === "wt-wt") return worldwide;
  const [country = "", language = ""] = region.split("-");
  const display = (type: "region" | "language", code: string) => {
    try { return new Intl.DisplayNames([locale, "en"], { type }).of(code) ?? code; } catch { return code; }
  };
  const name = display("region", country === "uk" ? "GB" : country.toUpperCase());
  const shared = WEB_SEARCH_REGIONS.filter((value) => value.startsWith(`${country}-`)).length > 1;
  return shared ? `${name} (${display("language", language)})` : name;
}

const safeOptions = (copy: WebSearchCopy): Array<[WebSearchSafeSearch, string]> => [
  ["strict", copy.safeStrict],
  ["moderate", copy.safeModerate],
  ["off", copy.safeOff],
];

const ROUTE = "/api/web-search/settings";
const api = createApiTransport();

// The settings record autosaves; the rest of the answer (service status, Vault
// handles) is read-only and follows the newest answer the server gave.
let latest: WebSearchSettingsSnapshot | null = null;
const latestListeners = new Set<() => void>();
const subscribeLatest = (listener: () => void) => {
  latestListeners.add(listener);
  return () => { latestListeners.delete(listener); };
};
const readLatest = () => latest;

function adopt(raw: unknown): WebSearchSettingsSnapshot {
  const result = parseWebSearchSettingsSnapshot(raw);
  if (!latest || result.revision >= latest.revision) {
    latest = result;
    for (const listener of [...latestListeners]) listener();
  }
  return result;
}

let currentLocale: () => string = () => "en";
const currentCopy = () => webSearchCopy(currentLocale());

export const webSearchSettingsSpec = defineSettingsDocument<WebSearchSettings>({
  id: "web-search.settings",
  load: async () => {
    const result = adopt(await api.get<unknown>(ROUTE));
    return { value: result.settings, revision: result.revision };
  },
  save: async (settings, expectedRevision) => {
    const result = adopt(await api.put<unknown>(ROUTE, { settings, expectedRevision }));
    return { value: result.settings, revision: result.revision };
  },
  // The Tavily service and its key are only valid together.
  validate: (value) => value.provider === "tavily" && !value.tavilyCredentialHandle ? currentCopy().tavilyNeedsKey : null,
  labels: () => {
    const copy = currentCopy();
    return {
      enabled: copy.enabled,
      provider: copy.provider,
      region: copy.region,
      safeSearch: copy.safeSearch,
      maxResults: copy.resultLimit,
      tavilyCredentialHandle: copy.credential,
    };
  },
});

/** Whether the viewer may change the Space's search settings. Unknown (null)
 *  while asking; a failed question leaves the server to refuse. */
function useCanManage(): boolean | null {
  const [canManage, setCanManage] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void api.get<{ activeSpaceId?: string; spaces?: Array<{ id: string; role: string }> }>("/api/spaces").then((body) => {
      const role = body.spaces?.find((space) => space.id === body.activeSpaceId)?.role;
      if (live) setCanManage(role === undefined || role === "owner" || role === "admin");
    }, () => { if (live) setCanManage(true); });
    return () => { live = false; };
  }, []);
  return canManage;
}

export default function WebSearchSettingsPage({ host }: { host: WebPackageHost }) {
  const locale = host.ui.locale.get();
  const copy = webSearchCopy(locale);
  currentLocale = () => host.ui.locale.get();
  const doc = useSettingsDocument(webSearchSettingsSpec);
  const snapshot = useSyncExternalStore(subscribeLatest, readLatest, readLatest);
  const canManage = useCanManage();

  // A revisit keeps the loaded record, so re-read it: the Vault may hold a new
  // key and another admin may have changed a value.
  useEffect(() => {
    if (doc.phase !== "ready") return;
    void api.get<unknown>(ROUTE).then((raw) => {
      const result = adopt(raw);
      doc.applyRemote({ value: result.settings, revision: result.revision });
    }).catch(() => {});
  }, []);

  const draft = doc.value;

  const { Button, Select } = host.ui.components;
  const handleOptions = draft?.tavilyCredentialHandle && !snapshot?.credentialHandles.some((item) => item.handle === draft.tavilyCredentialHandle)
    ? [{ handle: draft.tavilyCredentialHandle, label: `${draft.tavilyCredentialHandle} · ${copy.unavailable}` }, ...(snapshot?.credentialHandles ?? [])]
    : snapshot?.credentialHandles ?? [];

  if (doc.phase === "error") {
    return <ErrorState title={copy.loadFailed} error={doc.loadFailure} onRetry={doc.reload} />;
  }
  if (!snapshot || !draft) {
    return <EmptyState busy title={copy.loading} />;
  }

  const locked = canManage !== true;
  const missingTavilyKey = draft.provider === "tavily" && !draft.tavilyCredentialHandle;
  const providerHint = draft.provider === "keyless"
    ? copy.providerFreeHint
    : draft.provider === "tavily" ? copy.providerTavilyHint : copy.providerDescription;

  return (
    <div className="pkg-web-search-settings">
      <PageHead blurb={copy.description} />
      {canManage === false ? <Notice tone="info">{copy.adminOnly}</Notice> : null}

      <Section title={copy.searchSection}>
        <Row label={copy.enabled} hint={copy.enabledDescription} itemId="web-search.enabled">
          <Toggle on={draft.enabled} label={copy.enabled} disabled={locked} onChange={(checked) => doc.set({ enabled: checked })} />
        </Row>
        <Row label={copy.provider} hint={providerHint} itemId="web-search.provider" disabled={!draft.enabled}>
          <Seg
            value={draft.provider}
            label={copy.provider}
            disabled={locked}
            options={[["auto", copy.providerAuto], ["keyless", copy.providerFree], ["tavily", "Tavily"]]}
            onChange={(value) => doc.set({ provider: value })}
          />
        </Row>
        <Row label={copy.region} hint={copy.regionDescription} itemId="web-search.region" disabled={!draft.enabled}>
          <Select
            label={copy.region}
            ariaLabel={copy.region}
            value={draft.region}
            disabled={locked}
            options={WEB_SEARCH_REGIONS.map((region) => ({ value: region, label: regionLabel(region, locale, copy.regionWorldwide) }))}
            onChange={(value: unknown) => doc.set({ region: String(value) as WebSearchSettings["region"] })}
          />
        </Row>
        <Row label={copy.safeSearch} hint={copy.safeSearchDescription} itemId="web-search.safe-search" disabled={!draft.enabled}>
          <Seg
            value={draft.safeSearch}
            label={copy.safeSearch}
            disabled={locked}
            options={safeOptions(copy)}
            onChange={(value) => doc.set({ safeSearch: value })}
          />
        </Row>
      </Section>

      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />

      <Section
        title={copy.credentialSection}
        hint={copy.credentialDescription}
        action={<Button size="sm" variant="ghost" onClick={() => host.navigation.openSettingsPage("secure-safe")}>{copy.openVault}</Button>}
      >
        <Row
          label={copy.credential}
          hint={!snapshot.vaultAvailable
            ? <span className="pkg-web-search-settings__warning">{copy.vaultUnavailable}</span>
            : missingTavilyKey
              ? <span className="pkg-web-search-settings__warning">{copy.tavilyNeedsKey}</span>
              : handleOptions.length === 0 ? copy.noHandlesHint : copy.credentialHint}
          itemId="web-search.credential"
        >
          <Select
            label={copy.credential}
            ariaLabel={copy.credential}
            value={draft.tavilyCredentialHandle ?? ""}
            disabled={locked || !snapshot.vaultAvailable}
            options={[{ value: "", label: copy.noCredential }, ...handleOptions.map((item) => ({ value: item.handle, label: item.label && item.label !== item.handle ? `${item.label} · ${item.handle}` : item.handle }))]}
            onChange={(value: unknown) => {
              const handle = String(value);
              doc.set({ tavilyCredentialHandle: handle || undefined });
            }}
          />
        </Row>
      </Section>

      <Notice tone="info" className="pkg-web-search-settings__privacy" heading={copy.privacyTitle}>{copy.privacyDescription}</Notice>

      <AdvancedSettings labels={[copy.resultLimit, copy.providersTitle]} items={["web-search.result-limit", "web-search.providers"]}>
        <Row label={copy.resultLimit} hint={copy.resultLimitDescription} itemId="web-search.result-limit" disabled={!draft.enabled}>
          <Seg
            value={draft.maxResults}
            label={copy.resultLimit}
            disabled={locked}
            options={[5, 8, 10].map((value): [number, string] => [value, String(value)])}
            onChange={(value) => doc.set({ maxResults: value })}
          />
        </Row>
        <Section title={copy.providersTitle} itemId="web-search.providers">
          {snapshot.providers.map((provider) => (
            <Row
              key={provider.id}
              label={provider.name}
              hint={provider.keyed ? copy.configured : provider.requiresCredential ? copy.notConfigured : copy.keyless}
            >
              <Badge tone={provider.available ? "success" : "neutral"} dot>
                {provider.available ? copy.available : copy.unavailable}
              </Badge>
            </Row>
          ))}
        </Section>
      </AdvancedSettings>
    </div>
  );
}
