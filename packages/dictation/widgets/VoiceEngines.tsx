// Engines and keys: the whole server-side configuration of Listening, Voice,
// routing and stored keys, for the device that may change it. Provider/model
// names are capability data; every other user-facing string goes through the
// package's i18n catalog.
import {
  useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ChangeEvent, type KeyboardEvent, type ReactNode,
} from "react";
import {
  AZURE_SPEECH_REGIONS,
  DEFAULT_LOCAL_MODEL_ID,
  isAzureSpeechRegion,
  providerCapabilities,
  providerCatalog,
  rankVoices,
  TTS_PROVIDERS,
  ttsProviderInfo,
  voiceTier,
  type DictationLatencyPreference,
  type DictationProcessingPolicy,
  type DictationProviderId,
  type DictationTransport,
  type TtsProviderId,
  type VoiceCatalog,
  type VoiceVendor,
} from "@polyth/dictation";
import { api, type VoiceSettingsDto } from "@polyth/session/web-api";
import { setVoicePrefs, speak, stopSpeaking, useSpeechPlayback, useVoicePrefs } from "./voice.tsx";
import LocalVoicePicker from "./LocalVoicePicker.tsx";
import { announceEngineChange, mirrorDictationPrefs, type ServerDictationSettings } from "./voiceServerPrefs.ts";
import { joinFacts, languageName } from "./voiceFacts.ts";
import { BackLink, ViewHeading } from "./voiceParts.tsx";
import { HowTo } from "./voiceService.tsx";
import type { EngineTabId } from "./voiceRoute.ts";
import {
  defineSettingsDocument, EmptyState, ErrorState, FormField, Row, SettingsConflictNote, SettingsTabs, Toggle,
  useSettingsDocument,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, Select, StopIcon, TextInput, type TextInputProps } from "../../../apps/web/src/components/ui/index.ts";

const LANGS = ["auto", "uk-UA", "en-US", "en-GB", "de-DE", "fr-FR", "es-ES", "it-IT", "pt-BR", "ja-JP", "ko-KR", "zh-CN"];

export type ServerVoiceSettings = VoiceSettingsDto & {
  dictation: ServerDictationSettings;
  dictationKeyConfigured?: boolean;
  fallbackKeyConfigured?: boolean;
};

interface ProviderView {
  id: DictationProviderId;
  label: string;
  transports: readonly DictationTransport[];
  defaultModel?: string;
  available: boolean;
  reason?: string;
  local: boolean;
  publicApi: boolean;
  extension?: boolean;
}

interface LocalModelView {
  id: string;
  label: string;
  /** The local engine that runs it; older servers list Nemotron only. */
  provider?: string;
  preset?: "ultra" | "fast" | "balanced" | "accurate";
  state: "missing" | "downloading" | "installed" | "failed";
  downloadedBytes: number;
  totalBytes: number;
  languages: readonly string[];
  error?: string;
}

const isLocalEngine = (provider: string): provider is "local-nemotron" | "local-parakeet" =>
  provider === "local-nemotron" || provider === "local-parakeet";

/** The local models one engine runs. */
export function localModelsFor<T extends { provider?: string }>(models: readonly T[], provider: string): T[] {
  return models.filter((model) => (model.provider ?? "local-nemotron") === provider);
}

/** The model kept when switching to a local engine: the saved one if that
 *  engine runs it, otherwise its default. */
export function localModelChoice(models: readonly LocalModelView[], provider: string, saved: string | undefined): string {
  const family = localModelsFor(models, provider);
  if (saved && family.some((model) => model.id === saved)) return saved;
  return (family.find((model) => model.id === DEFAULT_LOCAL_MODEL_ID) ?? family[0])?.id ?? saved ?? DEFAULT_LOCAL_MODEL_ID;
}

interface LocalRuntimeView {
  state: "missing" | "downloading" | "installed" | "failed" | "unsupported";
  version: string;
  platform: string;
  arch: string;
  downloadedBytes: number;
  totalBytes?: number;
  error?: string;
}

const providerEnv = (provider: DictationProviderId): string => {
  switch (provider) {
    case "elevenlabs": return "ELEVENLABS_API_KEY";
    case "openai-live":
    case "openai-transcribe":
    case "openai-compatible": return "OPENAI_API_KEY";
    case "deepgram": return "DEEPGRAM_API_KEY";
    case "speechmatics": return "SPEECHMATICS_API_KEY";
    case "soniox": return "SONIOX_API_KEY";
    case "azure": return "AZURE_SPEECH_KEY";
    case "wispr": return "WISPR_API_KEY";
    default: return "";
  }
};

/** The catalog's vendor for an engine, found through the offers that apply
 *  it. The OpenAI-compatible adapter serves many hosts, so it has none. */
export function engineVendor(catalog: VoiceCatalog | undefined, role: "listen" | "speak", provider: string): { vendor: VoiceVendor; url: string } | undefined {
  if (!catalog || provider === "openai-compatible") return undefined;
  const offer = catalog.offers.find((candidate) => candidate.role === role && candidate.vendorId
    && (candidate.apply.kind === "listen" ? candidate.apply.provider === provider
      : candidate.apply.engine === "server" && candidate.apply.provider === provider));
  const vendor = offer?.vendorId ? catalog.vendors?.[offer.vendorId] : undefined;
  return vendor ? { vendor, url: offer?.needs.key?.url ?? vendor.keyUrl } : undefined;
}

const regionOptions = (current: string | undefined) => [
  ...(current && !AZURE_SPEECH_REGIONS.includes(current) ? [{ value: current, label: current }] : []),
  ...AZURE_SPEECH_REGIONS.map((region) => ({ value: region, label: region })),
];

const fetchJson = async <T,>(path: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(path, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { message?: string; error?: string };
    throw new Error(body.message ?? body.error ?? `HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
};

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

const languageLabel = (code: string): string =>
  !code || code === "auto" ? tr("settings.voicepage.autoDetect") : languageName(code);

const languageOptions = (current: string) =>
  [current || "auto", ...LANGS.filter((language) => language !== (current || "auto"))]
    .map((language) => ({ value: language, label: languageLabel(language) }));

const policyOptions = (provider: DictationProviderId): DictationProcessingPolicy[] => {
  if (provider === "web-speech") return ["browser-fallback"];
  const capability = providerCapabilities(provider);
  return capability?.local
    ? ["local-only", "prefer-local", "auto-fallback"]
    : ["prefer-cloud", "auto-fallback", "browser-fallback"];
};

const policyLabel = (policy: DictationProcessingPolicy): string => {
  switch (policy) {
    case "local-only": return tr("settings.voicepage.policyLocalOnly");
    case "prefer-local": return tr("settings.voicepage.policyPreferLocal");
    case "prefer-cloud": return tr("settings.voicepage.policyPreferCloud");
    case "auto-fallback": return tr("settings.voicepage.policyAutoFallback");
    case "browser-fallback": return tr("settings.voicepage.policyBrowserFallback");
  }
};

const transportLabel = (transport: DictationTransport): string => {
  switch (transport) {
    case "auto": return tr("settings.voicepage.transportAuto");
    case "direct-browser": return tr("settings.voicepage.transportDirect");
    case "server-proxy": return tr("settings.voicepage.transportServer");
    case "local-worker": return tr("settings.voicepage.transportLocal");
  }
};

const providerName = (id: DictationProviderId | undefined, providers: ProviderView[]): string =>
  id ? providers.find((item) => item.id === id)?.label ?? providerCapabilities(id)?.label ?? id : "";

const processingDescription = (settings: ServerDictationSettings, providers: ProviderView[]): string => {
  const engine = providerName(settings.provider, providers);
  const fallback = providerName(settings.fallbackProvider, providers);
  const local = Boolean(providerCapabilities(settings.provider)?.local);
  switch (settings.processingPolicy) {
    case "local-only":
      return tr("settings.voicepage.policyLocalOnlyHint");
    case "prefer-local":
      return fallback
        ? tr("settings.voicepage.policyPreferLocalHint", { fallback })
        : tr("settings.voicepage.policyNoBackupHint");
    case "prefer-cloud":
      return tr("settings.voicepage.policyPreferCloudHint", { engine });
    case "auto-fallback":
      if (!local) return tr("settings.voicepage.policyAutoCloudHint", { engine });
      return fallback
        ? tr("settings.voicepage.policyAutoLocalHint", { fallback })
        : tr("settings.voicepage.policyNoBackupHint");
    case "browser-fallback":
      return settings.provider === "web-speech"
        ? tr("settings.voicepage.policyBrowserOnlyHint")
        : tr("settings.voicepage.policyBrowserFallbackHint", { engine });
  }
};

type Tone = "ok" | "warn" | "error" | "muted";

/** Small status pill; the server reports availability as terse English, so the
 *  known reasons are rewritten into plain sentences here. */
function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`voice-status is-${tone}`}>{children}</span>;
}

const engineStatus = (
  provider: DictationProviderId,
  view: ProviderView | undefined,
  apiKeyEnv: string,
): { tone: Tone; text: string } | null => {
  if (!view) return null;
  if (view.available) return { tone: "ok", text: tr("settings.voicepage.statusReady") };
  const reason = view.reason ?? "";
  const capability = providerCapabilities(provider);
  if (reason.startsWith("missing ") || (!capability?.local && providerEnv(provider) && reason === "not configured for this route")) {
    return { tone: "warn", text: tr("settings.voicepage.statusKeyMissing", { env: apiKeyEnv || providerEnv(provider) }) };
  }
  if (reason === "local sherpa runtime is not downloaded") return { tone: "warn", text: tr("settings.voicepage.statusRuntimeMissing") };
  if (reason === "local model is not downloaded") return { tone: "warn", text: tr("settings.voicepage.statusModelMissing") };
  if (provider === "openai-compatible") return { tone: "warn", text: tr("settings.voicepage.statusServerMissing") };
  if (capability?.publicApi === false) return { tone: "muted", text: tr("settings.voicepage.statusPrivateAdapter") };
  return reason ? { tone: "muted", text: reason } : null;
};

const percent = (done: number, total: number | undefined): number =>
  total ? Math.min(100, Math.round((done / total) * 100)) : 0;

/** Inline two-step delete so a download or a stored key is never removed by a
 *  stray click. */
function DeleteButton({ busy = false, onConfirm, label = tr("settings.voicepage.delete") }: { busy?: boolean; onConfirm: () => void; label?: string }) {
  const [armed, setArmed] = useState(false);
  if (!armed) return <Button size="sm" variant="ghost" busy={busy} onClick={() => setArmed(true)}>{label}</Button>;
  return (
    <span className="voice-confirm" role="group" aria-label={label === tr("settings.voicepage.delete") ? tr("settings.voicepage.deleteConfirm") : label}>
      <Button size="sm" variant="ghost" onClick={() => setArmed(false)}>{tr("settings.voicepage.cancel")}</Button>
      <Button size="sm" variant="danger" busy={busy} onClick={() => { setArmed(false); onConfirm(); }}>{label}</Button>
    </span>
  );
}

// Known OpenAI-compatible endpoints. Groq's speech recognition has a free
// tier (an API key is still required); Kokoro-FastAPI runs free and local on
// its default port.
const STT_PRESETS = {
  groq: { baseUrl: "https://api.groq.com/openai/v1", model: "whisper-large-v3-turbo", apiKeyEnv: "GROQ_API_KEY" },
  openai: { baseUrl: "https://api.openai.com/v1", model: "whisper-1", apiKeyEnv: "OPENAI_API_KEY" },
} as const;

const TTS_PRESETS = {
  kokoro: { baseUrl: "http://localhost:8880/v1", model: "kokoro", voice: "af_heart", apiKeyEnv: "" },
  openai: { baseUrl: "https://api.openai.com/v1", model: "tts-1", voice: "alloy", apiKeyEnv: "OPENAI_API_KEY" },
} as const;

function PresetBar({ label, presets }: { label: string; presets: Array<{ id: string; label: string; apply: () => void }> }) {
  return (
    <div className="voice-presets" role="group" aria-label={label}>
      <span className="voice-presets-label">{label}</span>
      {presets.map((preset) => (
        <Button key={preset.id} size="sm" variant="quiet" onClick={preset.apply}>{preset.label}</Button>
      ))}
    </div>
  );
}

/** A field where a half-typed value would act (URL, variable name, model id,
 *  key): the typed text stays in the field until blur, Enter or leaving the
 *  page. */
function useCommitField(onCommit: (text: string) => void) {
  const [typed, setTyped] = useState<string | undefined>(undefined);
  const live = useRef<string | undefined>(undefined);
  const latest = useRef(onCommit);
  latest.current = onCommit;
  const commit = useCallback(() => {
    const text = live.current;
    if (text === undefined) return;
    live.current = undefined;
    setTyped(undefined);
    latest.current(text.trim());
  }, []);
  useEffect(() => commit, [commit]);
  return {
    typed,
    props: {
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        live.current = event.target.value;
        setTyped(event.target.value);
      },
      onBlur: commit,
      onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) commit();
      },
    },
  };
}

function CommitInput({ value, onCommit, ...props }: Omit<TextInputProps, "value" | "onChange" | "onBlur" | "onKeyDown"> & {
  value: string;
  onCommit: (next: string) => void;
}) {
  const field = useCommitField(onCommit);
  return <TextInput {...props} {...field.props} value={field.typed ?? value} />;
}

/** A key typed here goes to the server and never comes back; the field only
 *  knows whether one is saved. `pending` is a change the server has not
 *  confirmed: a new key, or `null` to forget the stored one. */
function KeyInput({ field, label, stored, pending, error, onKey }: {
  field?: { id: string; "aria-describedby"?: string };
  label: string;
  stored: boolean;
  pending: string | null | undefined;
  error?: string;
  /** `undefined` drops a change that has not been confirmed. */
  onKey: (next: string | null | undefined) => void;
}) {
  const input = useCommitField((key) => {
    if (key) onKey(key);
    else if (typeof pending === "string") onKey(undefined);
  });
  const saved = stored && pending !== null;
  return (
    <span className="voice-key">
      <TextInput
        {...field}
        type="password"
        autoComplete="off"
        spellCheck={false}
        className="voice-mono"
        invalid={Boolean(error)}
        value={input.typed ?? (typeof pending === "string" ? pending : "")}
        placeholder={tr(saved ? "settings.voicepage.apiKeySavedPlaceholder" : "settings.voicepage.apiKeyPlaceholder")}
        aria-label={label}
        {...input.props}
      />
      {saved && <DeleteButton label={tr("settings.voicepage.apiKeyRemove")} onConfirm={() => onKey(null)} />}
    </span>
  );
}

type TtsSettings = Required<ServerVoiceSettings["tts"]>;

/** Older servers omit the provider fields; they only speak OpenAI-compatible. */
const ttsSettings = (tts: ServerVoiceSettings["tts"]): TtsSettings => ({
  provider: "openai-compatible", secretKeyEnv: "", region: "", ...tts,
});

/** Where the server voice comes from, for the read-aloud hint. */
const ttsSource = (tts: ServerVoiceSettings["tts"]): string => {
  const settings = ttsSettings(tts);
  if (settings.provider !== "openai-compatible") return ttsProviderInfo(settings.provider).label;
  try { return new URL(settings.baseUrl).host; } catch { return settings.baseUrl; }
};

/** The whole server voice record. A save sends every section: the server
 *  resets an omitted one to its defaults. */
interface VoiceRecord {
  stt: ServerVoiceSettings["stt"];
  tts: TtsSettings;
  dictation: ServerDictationSettings;
  /** Typed keys on their way to the server, by slot; `null` forgets a stored
   *  one. A secret: never stored on the device, never read back. */
  keys: Record<string, string | null>;
}

type EditVoice = (change: (record: VoiceRecord) => VoiceRecord) => void;

/** What arrives with the record but is not a setting. */
interface VoiceFacts {
  /** Key slots holding a key; names only. */
  storedKeys: readonly string[];
  ttsConfigured: boolean;
}

let voiceFacts: VoiceFacts = { storedKeys: [], ttsConfigured: false };
const factListeners = new Set<() => void>();
const subscribeFacts = (listener: () => void) => {
  factListeners.add(listener);
  return () => { factListeners.delete(listener); };
};
const readFacts = () => voiceFacts;
const useVoiceFacts = () => useSyncExternalStore(subscribeFacts, readFacts, readFacts);

let confirmedDictation = "";
let confirmedRegion = "";
/** Set by Engines so the guide reads the server again; kept after it closes,
 *  because a save may still be on its way then. */
let reloadGuide = () => {};
/** A save that changed dictation is not mirrored into this device's prefs yet. */
let mirrorPending = false;

/** Adopt a server answer: its facts, and — after our own dictation change —
 *  the voice prefs the composer reads. */
const confirmVoice = (dto: VoiceSettingsDto) => {
  const saved = dto as ServerVoiceSettings & { revision?: number };
  const facts: VoiceFacts = { storedKeys: saved.storedKeys ?? [], ttsConfigured: saved.ttsConfigured };
  if (JSON.stringify(facts) !== JSON.stringify(voiceFacts)) {
    voiceFacts = facts;
    for (const listener of [...factListeners]) listener();
  }
  const dictation = JSON.stringify(saved.dictation);
  const mirror = mirrorPending && dictation !== confirmedDictation;
  confirmedDictation = dictation;
  confirmedRegion = saved.dictation.region ?? "";
  if (mirror) {
    mirrorPending = false;
    mirrorDictationPrefs(saved.dictation);
  }
  const value: VoiceRecord = { stt: saved.stt, tts: ttsSettings(saved.tts), dictation: saved.dictation, keys: {} };
  return { value, revision: saved.revision ?? null };
};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;
const PLAIN_VOICE = /^[A-Za-z0-9._-]+$/;
const BAD_KEY = /[\s\u0000-\u001f\u007f]/;

const isHttpUrl = (url: string): boolean => {
  try { return /^https?:$/.test(new URL(url).protocol); } catch { return false; }
};

/** The server's own heuristic for a key pasted into a "variable name" field. */
const looksLikePastedKey = (ref: string): boolean =>
  ref.length >= 20 && (/[^A-Za-z0-9_]/.test(ref) || (/[a-z]/.test(ref) && /[0-9]/.test(ref)));

const azureRegionError = (region: string): string | undefined =>
  isAzureSpeechRegion(region) ? undefined : `${tr("settings.voicepage.region")} (eastus)`;

/** The server's rules, per field, so an invalid value never leaves the device. */
const voiceErrors = ({ stt, tts, dictation, keys }: VoiceRecord) => {
  const url = (value: string) => value && !isHttpUrl(value) ? `${tr("settings.voicepage.serverUrl")} (https://…)` : undefined;
  const env = (value: string, label: string) => value && !ENV_NAME.test(value) ? `${label} (A–Z, 0–9, _)` : undefined;
  const badKey = Object.values(keys).some((key) => typeof key === "string" && (key.length > 4096 || BAD_KEY.test(key)));
  return {
    sttUrl: url(stt.baseUrl),
    sttEnv: env(stt.apiKeyEnv, tr("settings.voicepage.apiKeyVariable")),
    ttsUrl: url(tts.baseUrl),
    ttsEnv: env(tts.apiKeyEnv, tr("settings.voicepage.apiKeyVariable")),
    ttsSecretEnv: env(tts.secretKeyEnv, tr("settings.voicepage.secretKeyVariable")),
    // Azure regions become the host that receives the key: list members only.
    ttsRegion: !tts.region ? undefined
      : tts.provider === "azure" ? azureRegionError(tts.region)
        : AWS_REGION.test(tts.region) ? undefined : `${tr("settings.voicepage.region")} (us-east-1)`,
    dictationRegion: dictation.region ? azureRegionError(dictation.region) : undefined,
    ttsVoice: tts.provider !== "openai-compatible" && tts.voice && !PLAIN_VOICE.test(tts.voice)
      ? `${tr("settings.voicepage.voiceName")} (A–Z, 0–9, . _ -)` : undefined,
    dictationEnv: env(dictation.apiKeyEnv, tr("settings.voicepage.apiKeyVariable")),
    fallbackEnv: env(dictation.fallbackApiKeyEnv, tr("settings.voicepage.backupApiKeyVariable")),
    key: badKey ? tr("settings.voicepage.apiKey") : undefined,
  };
};

const voiceDocument = defineSettingsDocument<VoiceRecord>({
  id: "dictation.voice",
  load: async () => confirmVoice(await api.voiceSettings()),
  save: async ({ stt, tts, dictation, keys }, expectedRevision) => {
    if (JSON.stringify(dictation) !== confirmedDictation) mirrorPending = true;
    const next = {
      stt,
      tts,
      // The server keeps a region a writer omits; "" forgets it (Undo of the first choice).
      dictation: confirmedRegion && dictation.region === undefined ? { ...dictation, region: "" } : dictation,
      expectedRevision,
      ...(Object.keys(keys).length ? { keys } : {}),
    };
    const stored = confirmVoice(await api.voiceSettingsSave(next));
    // A new key or service address changes no preference, so say so too.
    announceEngineChange();
    reloadGuide();
    return stored;
  },
  validate: (value) => Object.values(voiceErrors(value)).find(Boolean) ?? null,
  secretKeys: ["keys"],
  // The guide and other devices write this record too.
  rereadOnOpen: true,
  labels: () => ({
    stt: tr("settings.voicepage.serverUrl"),
    tts: tr("voicepage.role.voice"),
    dictation: tr("voicepage.role.listening"),
  }),
});

const withKey = (record: VoiceRecord, slot: string, key: string | null | undefined): VoiceRecord => {
  const keys = { ...record.keys };
  if (key === undefined) delete keys[slot];
  else keys[slot] = key;
  return { ...record, keys };
};

const withDictation = (record: VoiceRecord, change: Partial<ServerDictationSettings>): VoiceRecord => {
  const dictation = { ...record.dictation, ...change };
  dictation.cloudFallback = Boolean(dictation.fallbackProvider)
    && (dictation.processingPolicy === "prefer-local" || dictation.processingPolicy === "auto-fallback");
  return { ...record, dictation };
};

/** The voice service Read aloud uses when Server is picked. */
function TtsServerForm({ record, edit, catalog }: { record: VoiceRecord; edit: EditVoice; catalog?: VoiceCatalog | undefined }) {
  const { tts, keys } = record;
  const { storedKeys } = useVoiceFacts();
  const errors = voiceErrors(record);
  const info = ttsProviderInfo(tts.provider);
  const keySlot = `tts:${tts.provider}`;
  const ttsVendor = engineVendor(catalog, "speak", tts.provider);
  const secretSlot = `tts-secret:${tts.provider}`;
  const patch = (change: Partial<TtsSettings>) => edit((current) => ({ ...current, tts: { ...current.tts, ...change } }));
  const setKey = (slot: string, key: string | null | undefined) => edit((current) => withKey(current, slot, key));
  // A key pasted as a variable name is used as a key, never kept as a name.
  const setEnv = (field: "apiKeyEnv" | "secretKeyEnv", slot: string, name: string) => {
    if (looksLikePastedKey(name)) setKey(slot, name);
    else patch({ [field]: name });
  };

  // A new service starts from its own defaults.
  const chooseProvider = (provider: TtsProviderId) => {
    if (provider === tts.provider) return;
    const next = ttsProviderInfo(provider);
    patch({
      provider,
      baseUrl: next.needsBaseUrl ? tts.baseUrl : "",
      model: next.defaultModel,
      voice: next.defaultVoice,
      apiKeyEnv: next.defaultApiKeyEnv,
      secretKeyEnv: next.defaultSecretKeyEnv,
      region: next.defaultRegion,
    });
  };

  return (
    <>
      <Row label={tr("settings.voicepage.ttsProvider")} {...(info.freeTier ? { hint: tr("settings.voicepage.ttsFreeTier", { value: info.freeTier }) } : {})} itemId="voice.ttsProvider">
        <Select
          value={tts.provider}
          label={info.label}
          ariaLabel={tr("settings.voicepage.ttsProvider")}
          options={TTS_PROVIDERS.map((provider) => ({ value: provider.id, label: provider.label }))}
          onChange={(provider) => chooseProvider(provider as TtsProviderId)}
        />
      </Row>
      {ttsVendor && <div className="vp-engine-howto" data-voice-howto={tts.provider}><HowTo vendor={ttsVendor.vendor} url={ttsVendor.url} /></div>}
      <div className="voice-server-group" key={tts.provider}>
        {info.needsBaseUrl && (
          <PresetBar label={tr("settings.voicepage.quickSetup")} presets={[
            { id: "kokoro", label: tr("settings.voicepage.presetKokoro"), apply: () => patch(TTS_PRESETS.kokoro) },
            { id: "openai", label: tr("settings.voicepage.presetOpenAI"), apply: () => patch(TTS_PRESETS.openai) },
          ]} />
        )}
        <div className="voice-server-grid">
          {info.needsBaseUrl && (
            <FormField label={tr("settings.voicepage.serverUrl")} hint={tr("settings.voicepage.serverUrlTtsHint")} error={errors.ttsUrl}>
              {(field) => <CommitInput {...field} value={tts.baseUrl} placeholder="https://host/v1" onCommit={(baseUrl) => patch({ baseUrl })} />}
            </FormField>
          )}
          <FormField label={tr("settings.voicepage.model")} optional>
            {(field) => <CommitInput {...field} value={tts.model} placeholder={info.defaultModel || tr("settings.voicepage.default")} onCommit={(model) => patch({ model })} />}
          </FormField>
          <FormField label={tr("settings.voicepage.voiceName")} optional error={errors.ttsVoice}>
            {(field) => <CommitInput {...field} value={tts.voice} placeholder={info.defaultVoice} onCommit={(voice) => patch({ voice })} />}
          </FormField>
          {info.needsRegion && tts.provider === "azure" && (
            <FormField label={tr("settings.voicepage.region")} hint={tr("voicepage.region.hint")} error={errors.ttsRegion}>
              {() => (
                <Select value={tts.region || info.defaultRegion} label={tts.region || info.defaultRegion} ariaLabel={tr("settings.voicepage.region")}
                  options={regionOptions(tts.region)} onChange={(region) => patch({ region })} />
              )}
            </FormField>
          )}
          {info.needsRegion && tts.provider !== "azure" && (
            <FormField label={tr("settings.voicepage.region")} optional error={errors.ttsRegion}>
              {(field) => <CommitInput {...field} className="voice-mono" value={tts.region} placeholder={info.defaultRegion} onCommit={(region) => patch({ region: region.toLowerCase() })} />}
            </FormField>
          )}
          <FormField label={tr("settings.voicepage.apiKey")} hint={tr("settings.voicepage.apiKeyHint")} optional={info.needsBaseUrl} error={errors.key}>
            {(field) => <KeyInput field={field} label={tr("settings.voicepage.apiKey")} stored={storedKeys.includes(keySlot)} pending={keys[keySlot]} error={errors.key} onKey={(key) => setKey(keySlot, key)} />}
          </FormField>
          {info.needsSecret && (
            <FormField label={tr("settings.voicepage.secretKey")} hint={tr("settings.voicepage.apiKeyHint")}>
              {(field) => <KeyInput field={field} label={tr("settings.voicepage.secretKey")} stored={storedKeys.includes(secretSlot)} pending={keys[secretSlot]} onKey={(key) => setKey(secretSlot, key)} />}
            </FormField>
          )}
          <FormField label={tr("settings.voicepage.apiKeyVariable")} hint={tr("settings.voicepage.apiKeyVariableHint")} optional error={errors.ttsEnv}>
            {(field) => <CommitInput {...field} className="voice-mono" value={tts.apiKeyEnv} placeholder={info.defaultApiKeyEnv || "OPENAI_API_KEY"} onCommit={(name) => setEnv("apiKeyEnv", keySlot, name)} />}
          </FormField>
          {info.needsSecret && (
            <FormField label={tr("settings.voicepage.secretKeyVariable")} hint={tr("settings.voicepage.apiKeyVariableHint")} optional error={errors.ttsSecretEnv}>
              {(field) => <CommitInput {...field} className="voice-mono" value={tts.secretKeyEnv} placeholder={info.defaultSecretKeyEnv} onCommit={(name) => setEnv("secretKeyEnv", secretSlot, name)} />}
            </FormField>
          )}
        </div>
      </div>
      <p className="voice-note">{tr(info.needsBaseUrl ? "settings.voicepage.ttsPresetHint" : "settings.voicepage.ttsHostedHint", { provider: info.label })}</p>
    </>
  );
}

function DictationProviderForm({
  record,
  edit,
  providers,
  models,
  runtime,
  onRefreshProviders,
  onRefreshModels,
  tab,
  catalog,
}: {
  catalog?: VoiceCatalog | undefined;
  /** The engine's own settings, or the routing between engines: two views of
   *  one record. */
  tab: EngineTabId;
  record: VoiceRecord;
  edit: EditVoice;
  providers: ProviderView[];
  models: LocalModelView[];
  runtime: LocalRuntimeView | null;
  onRefreshProviders: () => Promise<void>;
  onRefreshModels: () => Promise<void>;
}) {
  const value = record.dictation;
  const { keys } = record;
  const [modelBusy, setModelBusy] = useState(false);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const { storedKeys } = useVoiceFacts();
  const errors = voiceErrors(record);
  const patch = (change: Partial<ServerDictationSettings>) => edit((current) => withDictation(current, change));
  const setKey = (slot: string, key: string | null | undefined) => edit((current) => withKey(current, slot, key));
  // A key pasted as a variable name is used as a key, never kept as a name.
  const setEnv = (field: "apiKeyEnv" | "fallbackApiKeyEnv", provider: DictationProviderId, name: string) => {
    if (looksLikePastedKey(name)) setKey(`dictation:${provider}`, name);
    else patch({ [field]: name });
  };

  const capability = providerCapabilities(value.provider);
  const isLocal = Boolean(capability?.local);
  const isBrowser = value.provider === "web-speech";
  const localEngine = isLocalEngine(value.provider);
  // Only the selected engine's models: the two families share one setting,
  // and the server runs the engine's default for the other family's id.
  const familyModels = localModelsFor(models, value.provider);
  const localModel = familyModels.find((item) => item.id === value.localModel)
    ?? familyModels.find((item) => item.id === DEFAULT_LOCAL_MODEL_ID)
    ?? familyModels[0];
  const transportOptions = capability?.transports ?? ["auto"];
  const policies = policyOptions(value.provider);
  const needsFallbackProvider = isLocal
    && (value.processingPolicy === "prefer-local" || value.processingPolicy === "auto-fallback");
  const fallbackCandidates = providerCatalog().filter((provider) =>
    !provider.local && provider.id !== value.provider,
  );
  const status = engineStatus(value.provider, providers.find((item) => item.id === value.provider), value.apiKeyEnv);
  const fallbackStatus = value.fallbackProvider
    ? engineStatus(value.fallbackProvider, providers.find((item) => item.id === value.fallbackProvider), value.fallbackApiKeyEnv)
    : null;
  const isCustomServer = value.provider === "openai-compatible";
  const listenVendor = engineVendor(catalog, "listen", value.provider);

  const changeProvider = (provider: DictationProviderId) => {
    const nextCapability = providerCapabilities(provider);
    const preferredTransport: DictationTransport = provider === "web-speech" ? "direct-browser"
      : isLocalEngine(provider) ? "local-worker" : "auto";
    const processingPolicy: DictationProcessingPolicy = provider === "web-speech"
      ? "browser-fallback"
      : nextCapability?.local ? "local-only" : "prefer-cloud";
    patch({
      provider,
      transport: nextCapability?.transports.includes(preferredTransport) ? preferredTransport : nextCapability?.transports[0] ?? "auto",
      model: nextCapability?.defaultModel ?? "",
      localModel: isLocalEngine(provider) ? localModelChoice(models, provider, value.localModel) : value.localModel,
      apiKeyEnv: providerEnv(provider),
      processingPolicy,
      fallbackProvider: undefined,
      fallbackApiKeyEnv: "",
    });
  };

  const changePolicy = (processingPolicy: DictationProcessingPolicy) => {
    const keepFallback = isLocal
      && (processingPolicy === "prefer-local" || processingPolicy === "auto-fallback");
    patch({
      processingPolicy,
      ...(keepFallback ? {} : { fallbackProvider: undefined, fallbackApiKeyEnv: "" }),
    });
  };

  const changeFallback = (fallbackProvider: string) => {
    const provider = fallbackProvider ? fallbackProvider as DictationProviderId : undefined;
    patch({
      fallbackProvider: provider,
      fallbackApiKeyEnv: provider ? providerEnv(provider) : "",
    });
  };

  const modelAction = async (action: "download" | "delete") => {
    if (!localModel) return;
    setModelBusy(true);
    setActionError("");
    try {
      await fetchJson(
        `/api/dictation/models/${encodeURIComponent(localModel.id)}${action === "download" ? "/download" : ""}`,
        { method: action === "download" ? "POST" : "DELETE" },
      );
      await Promise.all([onRefreshModels(), onRefreshProviders()]);
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setModelBusy(false);
    }
  };

  const runtimeAction = async (action: "download" | "delete") => {
    setRuntimeBusy(true);
    setActionError("");
    try {
      await fetchJson("/api/dictation/runtime", { method: action === "download" ? "POST" : "DELETE" });
      await Promise.all([onRefreshModels(), onRefreshProviders()]);
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setRuntimeBusy(false);
    }
  };

  const downloadState = (state: LocalModelView["state"] | LocalRuntimeView["state"], done: number, total: number | undefined) => {
    switch (state) {
      case "installed": return <Status tone="ok">{tr("settings.voicepage.installed")}</Status>;
      case "downloading": return <Status tone="muted">{tr("settings.voicepage.downloading", { value: percent(done, total) })}</Status>;
      case "failed": return <Status tone="error">{tr("settings.voicepage.downloadFailed")}</Status>;
      case "unsupported": return <Status tone="muted">{tr("settings.voicepage.unsupportedDevice")}</Status>;
      default: return <Status tone="muted">{tr("settings.voicepage.notDownloaded")}</Status>;
    }
  };

  return (
    <div hidden={tab !== "listening" && tab !== "routing"}>
      <div className="vp-engine-panel" hidden={tab !== "listening"}>
      <Row
        label={tr("settings.voicepage.engine")}
        hint={status ? <Status tone={status.tone}>{status.text}</Status> : undefined}
        itemId="voice.dictation-provider"
      >
        <Select
          value={value.provider}
          label={capability?.label ?? value.provider}
          ariaLabel={tr("settings.voicepage.engine")}
          options={providerCatalog().map((provider) => ({ value: provider.id, label: provider.label }))}
          onChange={(provider) => changeProvider(provider as DictationProviderId)}
        />
      </Row>
      {isCustomServer && (
        <Row
          label={tr("settings.voicepage.serverUrl")}
          hint={(
            <>
              {tr("settings.voicepage.sttServerUrlHint")}
              <PresetBar label={tr("settings.voicepage.quickSetup")} presets={([["groq", "presetGroq"], ["openai", "presetOpenAI"]] as const).map(([id, label]) => ({
                id,
                label: tr(`settings.voicepage.${label}`),
                apply: () => {
                  const preset = STT_PRESETS[id];
                  edit((current) => withDictation(
                    { ...current, stt: { ...current.stt, baseUrl: preset.baseUrl } },
                    { model: preset.model, apiKeyEnv: preset.apiKeyEnv },
                  ));
                },
              }))} />
              {errors.sttUrl && <span className="settings-field-error" role="alert">{errors.sttUrl}</span>}
            </>
          )}
          itemId="voice.server"
        >
          <CommitInput
            value={record.stt.baseUrl}
            placeholder="https://host/v1"
            invalid={Boolean(errors.sttUrl)}
            onCommit={(baseUrl) => edit((current) => ({ ...current, stt: { ...current.stt, baseUrl } }))}
            aria-label={tr("settings.voicepage.serverUrl")}
          />
        </Row>
      )}
      {!isLocal && !isBrowser && listenVendor && (
        <div className="vp-engine-howto" data-voice-howto={value.provider}><HowTo vendor={listenVendor.vendor} url={listenVendor.url} /></div>
      )}
      {value.provider === "azure" && (
        <Row
          label={tr("settings.voicepage.region")}
          hint={errors.dictationRegion ? <span className="settings-field-error" role="alert">{errors.dictationRegion}</span> : tr("voicepage.region.hint")}
          itemId="voice.dictation-region"
        >
          <Select
            value={value.region ?? ""}
            label={value.region || tr("voicepage.region.choose")}
            ariaLabel={tr("settings.voicepage.region")}
            options={regionOptions(value.region)}
            onChange={(region) => patch({ region })}
          />
        </Row>
      )}
      {!isLocal && !isBrowser && (
        <Row
          label={tr("settings.voicepage.apiKey")}
          hint={errors.key ? <span className="settings-field-error" role="alert">{errors.key}</span> : tr("settings.voicepage.apiKeyHint")}
          itemId="voice.dictation-key"
        >
          <KeyInput
            key={value.provider}
            label={tr("settings.voicepage.apiKey")}
            stored={storedKeys.includes(`dictation:${value.provider}`)}
            pending={keys[`dictation:${value.provider}`]}
            error={errors.key}
            onKey={(key) => setKey(`dictation:${value.provider}`, key)}
          />
        </Row>
      )}
      {!isLocal && !isBrowser && (
        <Row
          label={tr("settings.voicepage.apiKeyVariable")}
          hint={errors.dictationEnv ? <span className="settings-field-error" role="alert">{errors.dictationEnv}</span> : tr("settings.voicepage.apiKeyVariableHint")}
        >
          <CommitInput
            key={value.provider}
            className="voice-mono"
            value={value.apiKeyEnv}
            placeholder={providerEnv(value.provider)}
            invalid={Boolean(errors.dictationEnv)}
            onCommit={(name) => setEnv("apiKeyEnv", value.provider, name)}
            aria-label={tr("settings.voicepage.apiKeyVariable")}
          />
        </Row>
      )}
      {!isLocal && !isBrowser && (
        <Row label={tr("settings.voicepage.model")} hint={tr("settings.voicepage.modelHint")}>
          <CommitInput
            key={value.provider}
            value={value.model}
            placeholder={capability?.defaultModel ?? ""}
            onCommit={(model) => patch({ model })}
            aria-label={tr("settings.voicepage.model")}
          />
        </Row>
      )}

      {localEngine && (
        <>
          <Row label={tr("settings.voicepage.speechRuntime")} hint={tr("settings.voicepage.speechRuntimeHint")} itemId="voice.local-runtime">
            {runtime ? (
              <>
                {downloadState(runtime.state, runtime.downloadedBytes, runtime.totalBytes)}
                {runtime.state === "installed" ? (
                  <DeleteButton busy={runtimeBusy} onConfirm={() => void runtimeAction("delete")} />
                ) : runtime.state !== "unsupported" ? (
                  <Button size="sm" busy={runtimeBusy} disabled={runtime.state === "downloading"} onClick={() => void runtimeAction("download")}>
                    {runtime.state === "failed" ? tr("settings.voicepage.retry") : tr("settings.voicepage.download")}
                  </Button>
                ) : null}
              </>
            ) : <Status tone="muted">{tr("settings.voicepage.checking")}</Status>}
          </Row>
          {runtime?.state === "downloading" && runtime.totalBytes ? (
            <progress className="voice-progress" value={runtime.downloadedBytes} max={runtime.totalBytes} />
          ) : null}
          {runtime?.error && <p className={runtime.state === "unsupported" ? "voice-note" : "settings-field-error"}>{runtime.error}</p>}

          {localModel && (
            <Row
              label={tr("settings.voicepage.localModel")}
              hint={tr("settings.voicepage.localModelHint", { size: Math.round(localModel.totalBytes / (1024 * 1024)) })}
              itemId="voice.local-model"
              top
            >
              <span className="voice-stack">
                <Select
                  value={localModel.id}
                  label={localModel.label}
                  ariaLabel={tr("settings.voicepage.localModel")}
                  options={familyModels.map((model) => ({ value: model.id, label: model.label }))}
                  onChange={(localModelId) => patch({ localModel: localModelId })}
                />
                <span className="voice-inline">
                  {downloadState(localModel.state, localModel.downloadedBytes, localModel.totalBytes)}
                  {localModel.state === "installed" ? (
                    <DeleteButton busy={modelBusy} onConfirm={() => void modelAction("delete")} />
                  ) : (
                    <Button size="sm" busy={modelBusy} disabled={localModel.state === "downloading"} onClick={() => void modelAction("download")}>
                      {localModel.state === "failed" ? tr("settings.voicepage.retry") : tr("settings.voicepage.download")}
                    </Button>
                  )}
                </span>
              </span>
            </Row>
          )}
          {localModel?.state === "downloading" && <progress className="voice-progress" value={localModel.downloadedBytes} max={localModel.totalBytes} />}
          {localModel?.error && <p className="settings-field-error">{localModel.error}</p>}
        </>
      )}

      <Row label={tr("settings.voicepage.spokenLanguage")} hint={tr("settings.voicepage.spokenLanguageHint")}>
        <Select
          value={value.language || "auto"}
          label={languageLabel(value.language)}
          ariaLabel={tr("settings.voicepage.spokenLanguage")}
          options={languageOptions(value.language)}
          onChange={(language) => patch({ language })}
        />
      </Row>
      <Row label={tr("settings.voicepage.priority")} hint={tr("settings.voicepage.priorityHint")}>
        <Select
          value={value.latencyPreference}
          label={tr("settings.voicepage.priority")}
          ariaLabel={tr("settings.voicepage.priority")}
          searchable={false}
          options={[
            { value: "lowest", label: tr("settings.voicepage.priorityFastest") },
            { value: "balanced", label: tr("settings.voicepage.priorityBalanced") },
            { value: "quality", label: tr("settings.voicepage.priorityAccurate") },
          ]}
          onChange={(latencyPreference) => patch({ latencyPreference: latencyPreference as DictationLatencyPreference })}
        />
      </Row>
      </div>
      <div className="vp-engine-panel" hidden={tab !== "routing"}>
      {transportOptions.length > 1 && (
        <Row label={tr("settings.voicepage.connection")} hint={tr("settings.voicepage.connectionHint")}>
          <Select
            value={value.transport}
            label={transportLabel(value.transport)}
            ariaLabel={tr("settings.voicepage.connection")}
            options={transportOptions.map((transport) => ({ value: transport, label: transportLabel(transport) }))}
            onChange={(transport) => patch({ transport: transport as DictationTransport })}
          />
        </Row>
      )}
      <Row label={tr("settings.voicepage.useChatContext")} hint={tr("settings.voicepage.useChatContextHint")}>
        <Toggle on={value.contextInjection} onChange={(contextInjection) => patch({ contextInjection })} label={tr("settings.voicepage.useChatContext")} />
      </Row>
      {policies.length > 1 && (
        <Row label={tr("settings.voicepage.ifItFails")} hint={processingDescription(value, providers)}>
          <Select
            value={value.processingPolicy}
            label={policyLabel(value.processingPolicy)}
            ariaLabel={tr("settings.voicepage.ifItFails")}
            options={policies.map((policy) => ({ value: policy, label: policyLabel(policy) }))}
            onChange={(policy) => changePolicy(policy as DictationProcessingPolicy)}
          />
        </Row>
      )}
      {needsFallbackProvider && (
        <Row
          label={tr("settings.voicepage.backupEngine")}
          hint={fallbackStatus ? <Status tone={fallbackStatus.tone}>{fallbackStatus.text}</Status> : tr("settings.voicepage.backupEngineHint")}
        >
          <Select
            value={value.fallbackProvider ?? ""}
            label={value.fallbackProvider ? providerName(value.fallbackProvider, providers) : tr("settings.voicepage.noBackup")}
            ariaLabel={tr("settings.voicepage.backupEngine")}
            options={[
              { value: "", label: tr("settings.voicepage.noBackup") },
              ...fallbackCandidates.map((provider) => ({ value: provider.id, label: provider.label })),
            ]}
            onChange={changeFallback}
          />
        </Row>
      )}
      {needsFallbackProvider && value.fallbackProvider && (
        <Row label={tr("settings.voicepage.backupApiKey")} hint={tr("settings.voicepage.apiKeyHint")}>
          <KeyInput
            key={value.fallbackProvider}
            label={tr("settings.voicepage.backupApiKey")}
            stored={storedKeys.includes(`dictation:${value.fallbackProvider}`)}
            pending={keys[`dictation:${value.fallbackProvider}`]}
            onKey={(key) => setKey(`dictation:${value.fallbackProvider}`, key)}
          />
        </Row>
      )}
      {needsFallbackProvider && value.fallbackProvider && (
        <Row
          label={tr("settings.voicepage.backupApiKeyVariable")}
          hint={errors.fallbackEnv ? <span className="settings-field-error" role="alert">{errors.fallbackEnv}</span> : tr("settings.voicepage.apiKeyVariableHint")}
        >
          <CommitInput
            key={value.fallbackProvider}
            className="voice-mono"
            value={value.fallbackApiKeyEnv}
            placeholder={providerEnv(value.fallbackProvider)}
            invalid={Boolean(errors.fallbackEnv)}
            onCommit={(name) => setEnv("fallbackApiKeyEnv", value.fallbackProvider!, name)}
            aria-label={tr("settings.voicepage.backupApiKeyVariable")}
          />
        </Row>
      )}

      </div>
      {actionError && <p className="settings-field-error" role="alert">{actionError}</p>}
    </div>
  );
}

/** The voice that reads replies, and the browser's or a built-in one's own
 *  choices. These are the person's; the server voice form below them is the
 *  computer's, and shown only where it may be changed. */
export function ReadAloudChoices({ server, catalog }: {
  /** The server's record and how to change it; absent on a device that may not. */
  server?: { record: VoiceRecord; saved: VoiceRecord; edit: EditVoice } | undefined;
  /** The guide's list, for each service's steps to get a key. */
  catalog?: VoiceCatalog | undefined;
}) {
  const prefs = useVoicePrefs();
  const playback = useSpeechPlayback();
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [ttsTest, setTtsTest] = useState<{ ok: boolean; text: string } | null>(null);
  const facts = useVoiceFacts();
  const saved = server?.saved;
  const serverVoiceReady = Boolean(saved) && facts.ttsConfigured;
  const hasSynthesis = typeof window !== "undefined" && "speechSynthesis" in window;

  useEffect(() => {
    if (!hasSynthesis) return;
    const load = () => setVoices(window.speechSynthesis.getVoices());
    load();
    window.speechSynthesis.onvoiceschanged = load;
    return () => { window.speechSynthesis.onvoiceschanged = null; };
  }, [hasSynthesis]);

  const testServerTts = async () => {
    setTtsTest(null);
    try {
      await api.ttsSpeak(tr("settings.voicepage.serverVoiceCheckSample"));
      setTtsTest({ ok: true, text: tr("settings.voicepage.serverVoiceWorks") });
    } catch (e) {
      setTtsTest({ ok: false, text: errorMessage(e) });
    }
  };

  const ttsHost = saved && facts.ttsConfigured ? ttsSource(saved.tts) : "";
  // Voices that can speak the read-aloud language, best first; the automatic
  // choice names the voice it resolves to so "Best available" is not a guess.
  const speechLang = !prefs.lang || prefs.lang === "auto" ? (typeof navigator !== "undefined" ? navigator.language : "en-US") : prefs.lang;
  const rankedVoices = useMemo(() => {
    const ranked = rankVoices(voices, speechLang);
    return ranked.length ? ranked : voices;
  }, [voices, speechLang]);
  const voiceLabel = (voice: SpeechSynthesisVoice) => {
    const tier = voiceTier(voice);
    return tier === "natural" ? `${voice.name} · ${tr("settings.voicepage.voiceNatural")}`
      : tier === "enhanced" ? `${voice.name} · ${tr("settings.voicepage.voiceEnhanced")}`
        : voice.name;
  };
  const bestVoiceLabel = rankedVoices[0]
    ? tr("settings.voicepage.bestVoiceValue", { voice: rankedVoices[0].name })
    : tr("settings.voicepage.default");
  const speaking = playback.phase === "loading" || playback.phase === "playing";
  const playbackError = playback.phase === "error" && playback.key === "voice.sample" ? playback.error : "";
  const engines = [
    { value: "local", label: tr("settings.voicepage.engineLocal") },
    { value: "browser", label: tr("settings.voicepage.engineBrowser") },
    { value: "server", label: tr("settings.voicepage.engineServer") },
  ];

  return (
    <>
      <Row
        label={tr("settings.voicepage.readAloudEngine")}
        hint={prefs.ttsEngine === "local"
          ? tr("settings.voicepage.ttsLocalHint")
          : prefs.ttsEngine === "server"
            ? serverVoiceReady
              ? tr("settings.voicepage.serverVoiceFrom", { value: ttsHost })
              : saved && !ttsProviderInfo(saved.tts.provider).needsBaseUrl
                // Saved, but the hosted service has no key yet.
                ? tr("settings.voicepage.ttsKeyMissing", { provider: ttsProviderInfo(saved.tts.provider).label })
                : tr("settings.voicepage.ttsServerSetup")
            : tr("settings.voicepage.ttsBrowserHint")}
        itemId="voice.ttsEngine"
      >
        <Select
          value={prefs.ttsEngine}
          label={tr("settings.voicepage.readAloudEngine")}
          ariaLabel={tr("settings.voicepage.readAloudEngine")}
          searchable={false}
          options={engines}
          onChange={(ttsEngine) => setVoicePrefs({ ttsEngine: ttsEngine as "local" | "browser" | "server" })}
        />
      </Row>
      <Row label={tr("settings.voicepage.language")} hint={tr("settings.voicepage.readAloudLanguageHint")}>
        <Select
          value={prefs.lang}
          label={languageLabel(prefs.lang)}
          ariaLabel={tr("settings.voicepage.language")}
          options={languageOptions(prefs.lang)}
          onChange={(lang) => setVoicePrefs({ lang })}
        />
      </Row>
      {/* Each engine shows only its own choices, right under it. */}
      {prefs.ttsEngine === "local" && <LocalVoicePicker lang={speechLang} />}
      {prefs.ttsEngine === "server" && server && <TtsServerForm record={server.record} edit={server.edit} catalog={catalog} />}
      {prefs.ttsEngine === "browser" && voices.length > 0 && (
        <Row label={tr("settings.voicepage.browserVoice")} hint={tr("settings.voicepage.browserVoiceHint")}>
          <Select
            value={prefs.voice ?? ""}
            label={prefs.voice || bestVoiceLabel}
            ariaLabel={tr("settings.voicepage.browserVoice")}
            options={[
              { value: "", label: bestVoiceLabel },
              ...rankedVoices.map((voice) => ({ value: voice.name, label: voiceLabel(voice) })),
            ]}
            onChange={(voice) => setVoicePrefs({ voice: voice || undefined })}
          />
        </Row>
      )}
      {/* Built-in voices preview themselves, in their own language. */}
      {prefs.ttsEngine !== "local" && (
        <Row
          label={tr("settings.voicepage.tryIt")}
          hint={playbackError
            ? <span className="settings-field-error">{playbackError}</span>
            : ttsTest
              ? <span className={ttsTest.ok ? "voice-ok" : "settings-field-error"}>{ttsTest.text}</span>
              : tr("settings.voicepage.tryItHint")}
        >
          {prefs.ttsEngine === "server" && serverVoiceReady && <Button size="sm" variant="ghost" onClick={() => void testServerTts()}>{tr("settings.voicepage.testServerTts")}</Button>}
          {speaking
            ? <Button size="sm" iconStart={StopIcon} onClick={stopSpeaking}>{tr("common.stop")}</Button>
            : <Button size="sm" onClick={() => speak(tr("settings.voicepage.voiceCheckSample"))}>{tr("settings.voicepage.speakSample")}</Button>}
        </Row>
      )}
    </>
  );
}

const slotLabel = (slot: string): string => {
  const [kind, ...rest] = slot.split(":");
  const id = rest.join(":");
  if (kind === "dictation" && id) {
    return joinFacts([providerCapabilities(id as DictationProviderId)?.label ?? id, tr("voicepage.role.listening")]);
  }
  if ((kind === "tts" || kind === "tts-secret") && id) {
    const known = TTS_PROVIDERS.some((provider) => provider.id === id);
    return joinFacts([
      known ? ttsProviderInfo(id as TtsProviderId).label : id,
      tr("voicepage.role.voice"),
      kind === "tts-secret" && tr("settings.voicepage.secretKey"),
    ]);
  }
  return joinFacts([tr("voicepage.keys.customServer"), tr(kind === "tts" ? "voicepage.role.voice" : "voicepage.role.listening")]);
};

/** The keys kept on this computer, by name only. Values are never read. */
function StoredKeys({ record, edit }: { record: VoiceRecord; edit: EditVoice }) {
  const { storedKeys } = useVoiceFacts();
  return (
    <>
      <p className="vp-meta">{tr("voicepage.keys.intro")}</p>
      {storedKeys.length === 0 && <p className="vp-text">{tr("voicepage.keys.none")}</p>}
      {storedKeys.map((slot) => (
        <Row key={slot} label={slotLabel(slot)} hint={tr("voicepage.key.saved")} itemId={`voice.key.${slot}`}>
          <DeleteButton busy={record.keys[slot] === null} label={tr("settings.voicepage.apiKeyRemove")}
            onConfirm={() => edit((current) => withKey(current, slot, null))} />
        </Row>
      ))}
    </>
  );
}

/** Reads what the server can run; its configuration is `voiceDocument`. */
function useEngines() {
  const [loaded, setLoaded] = useState(false);
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [models, setModels] = useState<LocalModelView[]>([]);
  const [runtime, setRuntime] = useState<LocalRuntimeView | null>(null);
  const [error, setError] = useState<unknown>(null);

  const refreshProviders = async () => {
    const result = await fetchJson<{ providers: ProviderView[] }>("/api/voice/providers");
    setProviders(result.providers);
  };
  const refreshModels = async () => {
    const result = await fetchJson<{ models: LocalModelView[]; runtime?: LocalRuntimeView }>("/api/dictation/models");
    setModels(result.models);
    setRuntime(result.runtime ?? null);
  };
  const reload = async () => {
    setError(null);
    try {
      await Promise.all([refreshProviders(), refreshModels()]);
      setLoaded(true);
    } catch (cause) {
      setLoaded(false);
      setProviders([]);
      setModels([]);
      setRuntime(null);
      setError(cause ?? new Error(tr("settings.voicepage.unavailable")));
    }
  };
  useEffect(() => { void reload(); }, []);

  const downloading = useMemo(
    () => models.some((model) => model.state === "downloading") || runtime?.state === "downloading",
    [models, runtime?.state],
  );
  useEffect(() => {
    if (!downloading) return;
    const timer = window.setInterval(() => void refreshModels().catch(() => {}), 1_000);
    return () => window.clearInterval(timer);
  }, [downloading]);

  return { loaded, providers, models, runtime, error, reload, refreshProviders, refreshModels };
}

export const ENGINE_TABS: readonly EngineTabId[] = ["listening", "voice", "routing", "keys"];

export default function VoiceEngines({ tab, onTab, onBack, onChanged, focus, catalog }: {
  tab: EngineTabId;
  /** The guide's list, when loaded: each service's steps to get a key. */
  catalog?: VoiceCatalog | undefined;
  onTab: (tab: EngineTabId) => void;
  onBack: () => void;
  /** The server's selection changed; the guide should be read again. */
  onChanged: () => void;
  focus: boolean;
}) {
  const engines = useEngines();
  const doc = useSettingsDocument(voiceDocument);
  useEffect(() => { reloadGuide = onChanged; }, [onChanged]);
  // A confirmed change moves what the engines can do.
  const confirmed = useRef(doc.saved);
  useEffect(() => {
    const previous = confirmed.current;
    confirmed.current = doc.saved;
    if (!previous || previous === doc.saved) return;
    void Promise.all([engines.refreshProviders(), engines.refreshModels()]).catch(() => {});
  }, [doc.saved]);
  const failure = engines.error ?? (doc.phase === "error" ? doc.loadFailure ?? new Error(tr("settings.voicepage.unavailable")) : null);
  const ready = !failure && engines.loaded && doc.value && doc.saved
    ? { record: doc.value, saved: doc.saved, edit: doc.set }
    : undefined;
  const labels: Record<EngineTabId, string> = {
    listening: tr("voicepage.role.listening"),
    voice: tr("voicepage.role.voice"),
    routing: tr("voicepage.engines.routing"),
    keys: tr("voicepage.engines.keys"),
  };
  return (
    <div className="vp-stack">
      <BackLink onClick={onBack} />
      <ViewHeading title={tr("voicepage.engines.title")} note={tr("voicepage.engines.note")} focus={focus} />
      <SettingsTabs
        tabs={ENGINE_TABS.map((id) => ({ id, label: labels[id] }))}
        value={tab}
        onChange={(id) => onTab(id as EngineTabId)}
        label={tr("voicepage.engines.title")}
      >
        {failure ? (
          <ErrorState compact title={tr("settings.voicepage.recognitionUnavailable")} error={failure}
            onRetry={() => { doc.reload(); void engines.reload(); }} />
        ) : ready ? (
          <>
            <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
            <DictationProviderForm
              tab={tab}
              record={ready.record}
              edit={ready.edit}
              providers={engines.providers}
              models={engines.models}
              runtime={engines.runtime}
              onRefreshProviders={engines.refreshProviders}
              onRefreshModels={engines.refreshModels}
              catalog={catalog}
            />
            <div className="vp-engine-panel" hidden={tab !== "voice"}>
              <ReadAloudChoices server={ready} catalog={catalog} />
            </div>
            {tab === "keys" && <StoredKeys record={ready.record} edit={ready.edit} />}
          </>
        ) : (
          <EmptyState compact busy title={tr("settings.voicepage.loading")} />
        )}
      </SettingsTabs>
    </div>
  );
}
