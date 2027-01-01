import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentCapabilityContributionRegistry, Disposable, RouteHandler } from "@polyth/contracts";
import {
  adoptLegacyPackageData,
  localOnlyRemoteAccess,
  packageDataDir,
  SERVER_VOICE_NOTICES,
  serverServiceKey,
  type ServerPackage,
  type ServerPackageHost,
} from "@polyth/plugins";
import {
  DEFAULT_LOCAL_MODEL_ID,
  DICTATION_RECORDING_LIMITS,
  ProviderRegistry,
  createDictationService,
  createWhisperSttAdapter,
  providerCapabilities,
  providerCatalog,
  providerToSttAdapter,
  recordingModelFor,
  selectDictationAdapter,
  type DictationContext,
  type DictationLatencyPreference,
  type DictationProcessingPolicy,
  type DictationProviderId,
  type DictationService,
  type DictationTransport,
  type SttAdapter,
} from "./index.ts";
import { createDeepgramSttAdapter } from "./deepgram.ts";
import { createElevenLabsSttAdapter } from "./elevenlabs.ts";
import { createWisprSttAdapter } from "./wispr.ts";
import { createOpenAIRealtimeSttAdapter } from "./openaiRealtime.ts";
import { createSpeechmaticsSttAdapter } from "./speechmatics.ts";
import { createSonioxSttAdapter } from "./soniox.ts";
import { createAzureSttAdapter } from "./azureSpeech.ts";
import { isAzureSpeechRegion } from "./azureRegions.ts";
import { createLocalModelManager, localModelCatalog, localModelFor, type LocalModelDescriptor } from "./localModels.ts";
import { localModelRoutes } from "./localModelRoutes.ts";
import { createLocalSttAdapter } from "./localNemotron.ts";
import { createLocalRuntimeManager, SHERPA_RUNTIME_VERSION } from "./localRuntime.ts";
import { localRuntimeRoutes } from "./localRuntimeRoutes.ts";
import { localVoiceCatalog, type LocalVoiceDescriptor } from "./localVoiceCatalog.ts";
import { createLocalTts } from "./localTts.ts";
import { localVoiceRoutes } from "./localVoiceRoutes.ts";
import { ttsProviderInfo, type TtsProviderId } from "./ttsCatalog.ts";
import { streamsPcm, synthesizeSpeech, synthesizeSpeechStream } from "./ttsProviders.ts";
import { VOICE_ENDPOINT_HOSTS } from "./voiceCatalog.ts";
import { createVoiceCatalogStore } from "./voiceCatalogStore.ts";
import { voiceGuideRoutes } from "./voiceGuideRoutes.ts";
import { createVoiceChecks } from "./voiceChecks.ts";
import { listenEndpointKey, speakEndpointKey } from "./voiceHealth.ts";
import { createSayScheduler } from "./sayScheduler.ts";
import { synthesizeSayClip } from "./saySpeech.ts";
import { createSayAgentTool, deliverSayJob } from "./sayTool.ts";
import { settingsPage } from "./settingsPage.ts";

interface VoiceEngineSettings {
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
}

interface VoiceDictationSettings {
  provider: DictationProviderId;
  transport: DictationTransport;
  model: string;
  localModel: string;
  language: string;
  contextInjection: boolean;
  processingPolicy: DictationProcessingPolicy;
  fallbackProvider?: DictationProviderId;
  fallbackApiKeyEnv: string;
  cloudFallback: boolean;
  latencyPreference: DictationLatencyPreference;
  apiKeyEnv: string;
  /** Azure Speech resource region; absent until one is chosen. */
  region?: string;
}

interface VoiceSettings {
  stt: VoiceEngineSettings & { language: string };
  tts: VoiceEngineSettings & { provider?: TtsProviderId; voice: string; secretKeyEnv?: string; region?: string };
  dictation: VoiceDictationSettings;
}

interface VoiceSettingsService {
  get(): VoiceSettings;
  put(next: unknown): VoiceSettings;
  /** Slots holding a key typed in Settings → Voice; names only. */
  storedKeys?(): string[];
  resolveKey(section: "stt" | "tts" | "dictation"): string | undefined;
  resolveTtsSecret?(): string | undefined;
  resolveDictationProviderKey(provider: DictationProviderId): string | undefined;
}

const DICTATION_STATUS: Record<string, number> = {
  "not-found": 404,
  "invalid-input": 400,
  audio_format_error: 400,
  protocol_error: 400,
  unavailable: 503,
  provider_unavailable: 503,
  invalid_credentials: 401,
  rate_limited: 429,
  network_error: 502,
  local_model_missing: 404,
  local_model_downloading: 409,
  local_model_failed: 500,
  worker_crashed: 503,
  session_expired: 409,
  unsupported_language: 400,
  limit: 429,
  backpressure_overflow: 429,
  conflict: 409,
  gap: 409,
  "out-of-order": 409,
  "too-long": 413,
};

const createSession = async (
  dictation: DictationService,
  body: () => Promise<Record<string, unknown>>,
) => {
  const input = await body();
  const rawContext = input.context;
  const context = rawContext && typeof rawContext === "object" && !Array.isArray(rawContext)
    ? rawContext as Partial<DictationContext>
    : undefined;
  if (input.mode !== undefined && input.mode !== "stream" && input.mode !== "batch") {
    throw Object.assign(new Error("mode must be \"stream\" or \"batch\""), { code: "invalid-input" });
  }
  return dictation.create({
    ...(input.sessionId ? { sessionId: String(input.sessionId) } : {}),
    ...(input.language ? { language: String(input.language) } : {}),
    ...(context ? { context } : {}),
    ...(input.mode === "batch" ? { mode: "batch" as const } : {}),
  });
};

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** Base64 length of one full recording chunk. */
const MAX_AUDIO_CHUNK_CHARS = Math.ceil(DICTATION_RECORDING_LIMITS.chunkBytes / 3) * 4;

/** A recording chunk travels as base64 JSON: a paired device's mutation body
 *  is read as JSON by the gateway before any handler runs. */
const decodeAudioChunk = (value: unknown): Uint8Array => {
  if (typeof value !== "string" || !value || value.length % 4 !== 0 || !BASE64.test(value)) {
    throw Object.assign(new Error("audio must be base64-encoded pcm_s16le"), { code: "invalid-input" });
  }
  if (value.length > MAX_AUDIO_CHUNK_CHARS) {
    throw Object.assign(
      new Error(`a recording chunk holds at most ${DICTATION_RECORDING_LIMITS.chunkBytes} bytes`),
      { code: "too-long" },
    );
  }
  return new Uint8Array(Buffer.from(value, "base64"));
};

/** The server's recognition routing choice. Paired devices cannot read
 *  `/api/settings/voice` (it names endpoints and key variables), so the
 *  capability carries just this — clients must not guess it from local prefs. */
export interface DictationSelection {
  provider: DictationProviderId;
  transport: DictationTransport;
  model: string;
  language: string;
  contextInjection: boolean;
  processingPolicy: DictationProcessingPolicy;
}

export function dictationRoutes(dictation: DictationService, selection?: () => DictationSelection): RouteHandler {
  return async ({ path, method, body, json, url }) => {
    try {
      if (path === "/api/dictation/capability" && method === "GET") {
        const mode = url?.searchParams.get("mode") === "batch" ? "batch" : "stream";
        json(200, { ...dictation.capability(mode), ...(selection ? { selection: selection() } : {}) });
        return true;
      }
      if ((path === "/api/dictation/sessions" || path === "/api/dictation") && method === "POST") {
        json(200, await createSession(dictation, body));
        return true;
      }

      let match = path.match(/^\/api\/dictation\/sessions\/([^/]+)\/audio$/);
      if (match && method === "POST") {
        // Live audio rides the /ws binary frames; this route only fills a
        // recording, whose chunks reach no provider before finalize.
        const current = dictation.get(match[1]!);
        if (!current) throw Object.assign(new Error(`dictation session ${match[1]} not found`), { code: "not-found" });
        if (current.mode !== "batch") {
          throw Object.assign(new Error("audio upload is only for recorded dictation"), { code: "conflict" });
        }
        const input = await body();
        const result = await dictation.push(match[1]!, Number(input.seq), decodeAudioChunk(input.audio));
        json(200, { ack: result.ack, duplicate: result.duplicate, ...(result.buffered ? { buffered: true } : {}) });
        return true;
      }

      match = path.match(/^\/api\/dictation\/sessions\/([^/]+)$/);
      if (match && method === "GET") {
        const session = dictation.get(match[1]!);
        json(session ? 200 : 404, session ?? { error: "not-found" });
        return true;
      }
      if (match && method === "DELETE") {
        dictation.cancel(match[1]!);
        json(200, { ok: true });
        return true;
      }

      match = path.match(/^\/api\/dictation\/sessions\/([^/]+)\/finalize$/);
      if (match && method === "POST") {
        json(200, await dictation.finalize(match[1]!));
        return true;
      }

      match = path.match(/^\/api\/dictation\/([^/]+)$/);
      if (match && match[1] !== "capability" && method === "GET") {
        const session = dictation.get(match[1]!);
        json(session ? 200 : 404, session ?? { error: "not-found" });
        return true;
      }
      if (match && method === "DELETE") {
        dictation.cancel(match[1]!);
        json(200, { ok: true });
        return true;
      }
      match = path.match(/^\/api\/dictation\/([^/]+)\/finalize$/);
      if (match && method === "POST") {
        json(200, await dictation.finalize(match[1]!));
        return true;
      }
      return false;
    } catch (error) {
      const failure = error as Error & { code?: string; retryAfterMs?: number };
      json(DICTATION_STATUS[failure.code ?? ""] ?? 500, {
        error: failure.code ?? "internal",
        message: failure.message,
        ...(typeof failure.retryAfterMs === "number" ? { retryAfterMs: failure.retryAfterMs } : {}),
      });
      return true;
    }
  };
}

/** Whether the server voice can be attempted: a server URL for an
 *  OpenAI-compatible server, the resolved key (pair) for a hosted service. */
/** Content type of a streamed reply: headerless signed 16-bit little-endian
 *  mono PCM, with the sample rate as a `rate` parameter. */
export const TTS_PCM_TYPE = "audio/pcm";

/** The key a spoken reply is sent with: a service host gets only a key held for it. */
const ttsKeyOf = (voice: VoiceSettingsService): string | undefined =>
  (voice.get().tts.provider ?? "openai-compatible") === "openai-compatible" ? speakEndpointKey(voice).key : voice.resolveKey("tts");

const ttsConfigured = (voice: VoiceSettingsService): boolean => {
  const tts = voice.get().tts;
  const info = ttsProviderInfo(tts.provider ?? "openai-compatible");
  if (info.needsBaseUrl) return !!tts.baseUrl && !(speakEndpointKey(voice).vendor && !speakEndpointKey(voice).key);
  return !!voice.resolveKey("tts") && (!info.needsSecret || !!voice.resolveTtsSecret?.())
    && (!info.needsRegion || !!(tts.region || info.defaultRegion));
};

/** Settings plus what is usable. Typed keys are reported by slot name only. */
const settingsView = (voice: VoiceSettingsService, settings: VoiceSettings) => ({
  ...settings,
  sttConfigured: !!settings.stt.baseUrl,
  ttsConfigured: ttsConfigured(voice),
  dictationKeyConfigured: !!voice.resolveDictationProviderKey(settings.dictation.provider),
  fallbackKeyConfigured: settings.dictation.fallbackProvider
    ? !!voice.resolveDictationProviderKey(settings.dictation.fallbackProvider)
    : false,
  storedKeys: voice.storedKeys?.() ?? [],
});

const providerDefaultEnv = (provider: DictationProviderId): string => {
  switch (provider) {
    case "elevenlabs": return "ELEVENLABS_API_KEY";
    case "deepgram": return "DEEPGRAM_API_KEY";
    case "speechmatics": return "SPEECHMATICS_API_KEY";
    case "soniox": return "SONIOX_API_KEY";
    case "azure": return "AZURE_SPEECH_KEY";
    case "wispr": return "WISPR_API_KEY";
    case "openai-live":
    case "openai-transcribe":
    case "openai-compatible": return "OPENAI_API_KEY";
    default: return "";
  }
};

const providerAvailability = (
  voice: VoiceSettingsService,
  providers: ProviderRegistry,
  localModelInstalled?: (id: string) => boolean,
  localRuntimeInstalled?: () => boolean,
) => {
  const settings = voice.get();
  const selected = settings.dictation.provider;
  const fallback = settings.dictation.fallbackProvider;
  return providerCatalog().map((provider) => {
    const extension = providers.get(provider.id);
    const extensionAvailability = extension?.available();
    if (extension && extensionAvailability?.available) {
      return { ...provider, available: true, extension: true };
    }

    let available = false;
    let reason: string | undefined;
    const participating = provider.id === selected || provider.id === fallback;
    if (["elevenlabs", "wispr", "deepgram", "openai-live", "openai-transcribe", "speechmatics", "soniox", "azure"].includes(provider.id)) {
      const key = !!voice.resolveDictationProviderKey(provider.id);
      const region = provider.id !== "azure" || isAzureSpeechRegion(settings.dictation.region);
      available = key && region;
      if (!available) reason = !participating
        ? "not configured for this route"
        : !key
          ? `missing ${provider.id === fallback ? settings.dictation.fallbackApiKeyEnv : settings.dictation.apiKeyEnv || providerDefaultEnv(provider.id)}`
          : "Azure Speech region is not set";
    } else if (provider.id === "openai-compatible") {
      const endpoint = listenEndpointKey(voice);
      available = !!settings.stt.baseUrl && !(endpoint.vendor && !endpoint.key);
      if (!available) reason = !participating
        ? "not configured for this route"
        : settings.stt.baseUrl ? "missing key for this service" : "OpenAI-compatible STT base URL is missing";
    } else if (provider.id === "local-nemotron" || provider.id === "local-parakeet") {
      const model = localModelFor(provider.id, settings.dictation.localModel);
      const modelReady = !!model && !!localModelInstalled?.(model.id);
      const runtimeReady = !!localRuntimeInstalled?.();
      available = modelReady && runtimeReady;
      if (!runtimeReady) reason = "local sherpa runtime is not downloaded";
      else if (!modelReady) reason = "local model is not downloaded";
    } else if (provider.id === "web-speech") {
      available = provider.id === selected || settings.dictation.processingPolicy === "browser-fallback";
    } else if (extension && extensionAvailability && !extensionAvailability.available) {
      reason = extensionAvailability.reason ?? "registered provider is unavailable";
    } else {
      reason = provider.publicApi ? "provider adapter not enabled yet" : "private provider adapter is not registered";
    }
    return { ...provider, available, ...(reason ? { reason } : {}) };
  });
};

const tokenFailure = (status: number): { status: number; code: string } => status === 429
  ? { status: 429, code: "rate_limited" }
  : status === 401 || status === 403
    ? { status: 401, code: "invalid_credentials" }
    : { status: 502, code: "provider_unavailable" };

/** One line for the server's own log when a dictation or spoken-reply run
 *  fails: which service, which phase, the HTTP status or code. Never a key,
 *  audio or a transcript. */
const failureLine = (info: { role: "listen" | "speak"; provider: string; phase: string; status?: number; code?: string }): string =>
  `[voice] ${info.role} failed provider=${info.provider} phase=${info.phase}`
  + `${info.status !== undefined ? ` status=${info.status}` : ""}${info.code ? ` code=${info.code}` : ""}`;

export function voiceRoutes(deps: {
  onSpeakFailure?: (info: { provider: string; status?: number; code?: string }) => void;
  voice: VoiceSettingsService;
  providers: ProviderRegistry;
  fetchFn?: typeof fetch;
  summarize?: (text: string, userId?: string) => Promise<string>;
  localModelInstalled?: (id: string) => boolean;
  localRuntimeInstalled?: () => boolean;
}): RouteHandler {
  const fetchFn = deps.fetchFn ?? fetch;
  return async (request) => {
    const { path, method, json } = request;
    if (path === "/api/settings/voice" && method === "GET") {
      json(200, settingsView(deps.voice, deps.voice.get()));
      return true;
    }
    if (path === "/api/settings/voice" && method === "PUT") {
      json(200, settingsView(deps.voice, deps.voice.put(await request.body())));
      return true;
    }
    if (path === "/api/voice/providers" && method === "GET") {
      json(200, { providers: providerAvailability(deps.voice, deps.providers, deps.localModelInstalled, deps.localRuntimeInstalled) });
      return true;
    }
    if (path === "/api/dictation/token" && method === "POST") {
      const settings = deps.voice.get().dictation;
      const input = await request.body();
      const provider = String(input.provider ?? settings.provider) as DictationProviderId;
      const directCloudAllowed = settings.processingPolicy === "prefer-cloud"
        || settings.processingPolicy === "browser-fallback";
      const directProvider = provider === "elevenlabs" || provider === "wispr" || provider === "deepgram";
      if (!directProvider || settings.provider !== provider || !directCloudAllowed) {
        json(400, {
          error: "provider_unavailable",
          message: "Direct dictation tokens require the requested provider to be the selected cloud provider and a direct-compatible cloud-processing policy",
        });
        return true;
      }
      const key = deps.voice.resolveDictationProviderKey(provider);
      if (!key) {
        json(401, { error: "invalid_credentials", message: `missing ${settings.apiKeyEnv || providerDefaultEnv(provider)}` });
        return true;
      }
      try {
        if (provider === "elevenlabs") {
          const response = await fetchFn("https://api.elevenlabs.io/v1/single-use-token/realtime_scribe", {
            method: "POST",
            headers: { "xi-api-key": key },
          });
          if (!response.ok) {
            const failure = tokenFailure(response.status);
            json(failure.status, { error: failure.code, message: `ElevenLabs token request failed: HTTP ${response.status}` });
            return true;
          }
          const payload = await response.json() as { token?: unknown };
          if (typeof payload.token !== "string" || !payload.token) {
            json(502, { error: "protocol_error", message: "ElevenLabs token response did not include a token" });
            return true;
          }
          json(200, { provider: "elevenlabs", token: payload.token, expiresInSeconds: 900 });
          return true;
        }

        if (provider === "deepgram") {
          const response = await fetchFn("https://api.deepgram.com/v1/auth/grant", {
            method: "POST",
            headers: {
              authorization: `Token ${key}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ttl_seconds: 60 }),
          });
          if (!response.ok) {
            const failure = tokenFailure(response.status);
            json(failure.status, { error: failure.code, message: `Deepgram token request failed: HTTP ${response.status}` });
            return true;
          }
          const payload = await response.json() as { access_token?: unknown; expires_in?: unknown };
          if (typeof payload.access_token !== "string" || !payload.access_token) {
            json(502, { error: "protocol_error", message: "Deepgram token response did not include an access token" });
            return true;
          }
          json(200, {
            provider: "deepgram",
            token: payload.access_token,
            expiresInSeconds: typeof payload.expires_in === "number" ? payload.expires_in : 60,
          });
          return true;
        }

        const clientId = String(input.clientId ?? "").trim().slice(0, 128);
        if (!clientId || !/^[A-Za-z0-9._:-]+$/.test(clientId)) {
          json(400, { error: "invalid-input", message: "Wispr clientId is required and must be an opaque identifier" });
          return true;
        }
        void fetchFn("https://platform-api.wisprflow.ai/api/v1/dash/warmup_dash", {
          headers: { authorization: `Bearer ${key}` },
        }).catch(() => {});
        const response = await fetchFn("https://platform-api.wisprflow.ai/api/v1/dash/generate_access_token", {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ client_id: clientId, duration_secs: 900 }),
        });
        if (!response.ok) {
          const failure = tokenFailure(response.status);
          json(failure.status, { error: failure.code, message: `Wispr Flow token request failed: HTTP ${response.status}` });
          return true;
        }
        const payload = await response.json() as { access_token?: unknown; expires_in?: unknown };
        if (typeof payload.access_token !== "string" || !payload.access_token) {
          json(502, { error: "protocol_error", message: "Wispr Flow token response did not include an access token" });
          return true;
        }
        json(200, {
          provider: "wispr",
          token: payload.access_token,
          expiresInSeconds: typeof payload.expires_in === "number" ? payload.expires_in : 900,
        });
      } catch (error) {
        json(502, {
          error: "network_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return true;
    }
    if (path === "/api/tts/speak" && method === "POST") {
      const input = await request.body();
      const text = String(input.text ?? "").trim();
      if (!text) {
        json(400, { error: "invalid-input", message: "text is required" });
        return true;
      }
      const settings = deps.voice.get().tts;
      const provider = settings.provider ?? "openai-compatible";
      const info = ttsProviderInfo(provider);
      if (!ttsConfigured(deps.voice)) {
        json(503, {
          error: "unavailable",
          message: info.needsBaseUrl
            ? "no text-to-speech server configured (Settings → Voice)"
            : info.needsRegion && !settings.region && !info.defaultRegion
              ? `${info.label} region is not set (Settings → Voice)`
              : `${info.label} key is not set in the server environment (Settings → Voice)`,
        });
        return true;
      }
      const speakFailed = (id: string, error: unknown): void => {
        const failed = error as { status?: unknown; code?: unknown } | null;
        deps.onSpeakFailure?.({
          provider: id,
          ...(typeof failed?.status === "number" ? { status: failed.status } : {}),
          ...(typeof failed?.code === "string" ? { code: failed.code } : {}),
        });
      };
      const voiceOverride = String(input.voice ?? "");
      if (voiceOverride && !info.needsBaseUrl && !/^[A-Za-z0-9._-]{1,200}$/.test(voiceOverride)) {
        json(400, { error: "invalid-input", message: "voice must be a plain voice name or id" });
        return true;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      const synthesis = {
        settings: {
          provider,
          baseUrl: settings.baseUrl,
          model: String(input.model ?? "").slice(0, 200) || settings.model,
          voice: voiceOverride || settings.voice,
          region: settings.region ?? "",
        },
        text,
        ...(input.lang ? { lang: String(input.lang).slice(0, 35) } : {}),
        ...(ttsKeyOf(deps.voice) ? { key: ttsKeyOf(deps.voice)! } : {}),
        ...(deps.voice.resolveTtsSecret?.() ? { secret: deps.voice.resolveTtsSecret()! } : {}),
        fetchFn,
        signal: controller.signal,
      };
      // A client that can play audio while it arrives asks for the stream;
      // services without one, and older clients, get the whole clip.
      if (input.stream === true && streamsPcm(provider)) {
        const res = request.res;
        // The listener stopped the reply (or left): stop paying for it.
        const gone = () => controller.abort();
        res.on("close", gone);
        try {
          const audio = await synthesizeSpeechStream(synthesis);
          res.writeHead(200, {
            "content-type": `${TTS_PCM_TYPE};rate=${audio.sampleRate}`,
            "cache-control": "no-store",
            "x-accel-buffering": "no",
          });
          const reader = audio.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            // Respect a slow listener instead of buffering the clip in memory.
            if (value?.byteLength && !res.write(value)) {
              await new Promise<void>((resolve) => {
                const settle = () => {
                  res.off("drain", settle);
                  res.off("close", settle);
                  resolve();
                };
                res.once("drain", settle);
                res.once("close", settle);
              });
            }
            if (res.destroyed) {
              void reader.cancel().catch(() => {});
              break;
            }
          }
          if (!res.destroyed) res.end();
        } catch (error) {
          // Before any audio the caller can still fall back; afterwards the
          // only honest signal left is a cut connection.
          speakFailed(provider, error);
          if (!res.headersSent) {
            json(502, { error: "upstream", message: error instanceof Error ? error.message : String(error) });
          } else {
            res.destroy();
          }
        } finally {
          clearTimeout(timer);
          res.off("close", gone);
        }
        return true;
      }
      try {
        const clip = await synthesizeSpeech(synthesis);
        request.res.writeHead(200, {
          "content-type": clip.contentType,
          "content-length": clip.audio.byteLength,
          "cache-control": "no-store",
        });
        request.res.end(clip.audio);
        return true;
      } catch (error) {
        speakFailed(provider, error);
        json(502, {
          error: "upstream",
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        clearTimeout(timer);
      }
      return true;
    }
    if (path === "/api/tts/summarize" && method === "POST") {
      if (!deps.summarize) {
        json(503, {
          error: "unavailable",
          message: "no small model configured for summarize-speak",
        });
        return true;
      }
      const input = await request.body();
      const text = String(input.text ?? "").trim();
      if (!text) {
        json(400, { error: "invalid-input", message: "text is required" });
        return true;
      }
      try {
        json(200, { text: (await deps.summarize(text, request.space.userId)).trim() });
      } catch (error) {
        json(502, {
          error: "upstream",
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return true;
    }
    return false;
  };
}

export const DICTATION_REMOTE_ACCESS = {
  // The paired-device surface intentionally exposes only the rules below,
  // but every exposed rule still has to belong to a declared route scope.
  // Voice provider availability lives under /api/voice while the streaming
  // session/token lifecycle lives under /api/dictation.
  ...localOnlyRemoteAccess(["dictation", "voice", "tts"]),
  http: [
    { methods: ["GET"] as const, path: "/api/dictation/capability", capability: "dictation.use", mutation: false },
    { methods: ["POST"] as const, path: "/api/dictation/sessions", capability: "dictation.use", mutation: true, maxBodyBytes: 16 * 1024 },
    { methods: ["GET"] as const, path: "/api/dictation/sessions/:id", capability: "dictation.use", mutation: false },
    { methods: ["DELETE"] as const, path: "/api/dictation/sessions/:id", capability: "dictation.use", mutation: true },
    { methods: ["POST"] as const, path: "/api/dictation/sessions/:id/finalize", capability: "dictation.use", mutation: true, maxBodyBytes: 256 },
    // One base64 recording chunk (DICTATION_RECORDING_LIMITS.chunkBytes of
    // PCM) plus its JSON envelope.
    { methods: ["POST"] as const, path: "/api/dictation/sessions/:id/audio", capability: "dictation.use", mutation: true, maxBodyBytes: 768 * 1024 },
    { methods: ["GET"] as const, path: "/api/voice/providers", capability: "dictation.use", mutation: false },
    // The guide a phone reads: the list of ready-made choices and what this
    // installation has. Applying a choice and refreshing the list change the
    // server's settings and stay on its own screen.
    { methods: ["GET"] as const, path: "/api/voice/guide", capability: "dictation.use", mutation: false },
    { methods: ["POST"] as const, path: "/api/dictation/token", capability: "dictation.use", mutation: true, maxBodyBytes: 512 },
    // Built-in voices run on this server at no cost, so a paired phone may
    // pick one and hear it. Installing/removing voices and the paid custom
    // server voice (`/api/tts/speak`) stay on the server's own screen.
    { methods: ["GET"] as const, path: "/api/tts/voices", capability: "dictation.use", mutation: false },
    { methods: ["POST"] as const, path: "/api/tts/local", capability: "dictation.use", mutation: true, maxBodyBytes: 16 * 1024 },
  ],
};

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const voice = host.services.require(
    serverServiceKey<VoiceSettingsService>("voice.settings"),
  );
  const providers = new ProviderRegistry();
  host.services.provide(serverServiceKey<ProviderRegistry>("dictation.providers"), providers);

  const dataDir = packageDataDir(host);
  // Before the package owned a directory it wrote `<dataDir>/models`,
  // `<dataDir>/runtime` and `<dataDir>/voices` — generic names other owners
  // may also use. Adopt only entries this package created: the sherpa runtime
  // dirs and the ids from its own model/voice catalogs.
  const legacyEntries = (name: string): string[] => {
    try {
      return readdirSync(join(host.storageDir, name));
    } catch {
      return [];
    }
  };
  const modelIds = new Set(localModelCatalog().map((model) => model.id));
  const voiceIds = new Set(localVoiceCatalog().map((voice) => voice.id));
  adoptLegacyPackageData(host, [
    ...legacyEntries("runtime")
      .filter((name) => name.startsWith("sherpa-onnx-node-"))
      .map((name) => `runtime/${name}`),
    ...legacyEntries("models")
      .filter((name) => modelIds.has(name))
      .map((name) => `models/${name}`),
    ...legacyEntries("voices")
      .filter((name) => voiceIds.has(name))
      .map((name) => `voices/${name}`),
  ]);
  const modelsRoot = join(dataDir, "models");
  const runtimeRoot = join(dataDir, "runtime");
  const localModels = createLocalModelManager({ root: modelsRoot });
  const localVoices = createLocalModelManager<LocalVoiceDescriptor>({ root: join(dataDir, "voices"), catalog: localVoiceCatalog });
  const localRuntime = createLocalRuntimeManager({ root: runtimeRoot });
  const voiceCatalog = createVoiceCatalogStore({
    dir: dataDir,
    limits: { hosts: VOICE_ENDPOINT_HOSTS, localModels: [...modelIds], localVoices: [...voiceIds] },
  });
  const runtimePath = () => join(runtimeRoot, `sherpa-onnx-node-${SHERPA_RUNTIME_VERSION}`);
  let localAdapter: SttAdapter | null = null;
  let localAdapterKey = "";

  const installedLocalModel = (id: string): string | null => {
    const path = join(modelsRoot, id);
    return existsSync(path) ? path : null;
  };
  const installedLocalRuntime = (): string | null => {
    const path = runtimePath();
    return existsSync(path) ? path : null;
  };

  // The catalog entry, never the provider setting alone, decides which
  // recognizer loads a model directory.
  const localModelAdapter = (model: LocalModelDescriptor | undefined): SttAdapter | null => {
    if (!model) return null;
    const modelDir = installedLocalModel(model.id);
    const runtimeDir = installedLocalRuntime();
    if (!modelDir || !runtimeDir) return null;
    const key = `${runtimeDir}\0${modelDir}`;
    if (!localAdapter || localAdapterKey !== key) {
      (localAdapter as (SttAdapter & { dispose?(): void }) | null)?.dispose?.();
      localAdapter = createLocalSttAdapter({
        model,
        modelDir,
        runtimeDir,
        // A large model takes longer to load: 30 s, plus a minute per GB.
        startupTimeoutMs: 30_000 + Math.ceil(model.archiveBytes / 1e9 * 60_000),
      });
      localAdapterKey = key;
    }
    return localAdapter;
  };

  const registeredAdapter = (id: DictationProviderId): SttAdapter | null => {
    const provider = providers.get(id);
    if (!provider) return null;
    const availability = provider.available();
    return availability.available ? providerToSttAdapter(provider) : null;
  };

  const adapterFor = (
    id: DictationProviderId,
    settings: VoiceSettings,
    primary: boolean,
  ): SttAdapter | null => {
    const extension = registeredAdapter(id);
    if (extension) return extension;

    if (id === "local-nemotron" || id === "local-parakeet") {
      return localModelAdapter(localModelFor(id, settings.dictation.localModel));
    }
    if (id === "web-speech") return null;

    const apiKey = voice.resolveDictationProviderKey(id);
    const model = primary && settings.dictation.provider === id && settings.dictation.model
      ? settings.dictation.model
      : providerCapabilities(id)?.defaultModel ?? "";

    if (id === "elevenlabs") {
      return apiKey ? createElevenLabsSttAdapter({
        apiKey,
        model: model || "scribe_v2_realtime",
        recordingModel: recordingModelFor(id, model) ?? "scribe_v2",
      }) : null;
    }
    if (id === "wispr") {
      return apiKey ? createWisprSttAdapter({ apiKey }) : null;
    }
    if (id === "deepgram") {
      return apiKey ? createDeepgramSttAdapter({ apiKey, model: model || "nova-3" }) : null;
    }
    if (id === "openai-live" || id === "openai-transcribe") {
      return apiKey ? createOpenAIRealtimeSttAdapter({
        apiKey,
        model: model || (id === "openai-live" ? "gpt-live-transcribe" : "gpt-transcribe"),
        recordingModel: recordingModelFor(id, model) ?? "gpt-transcribe",
        latencyPreference: settings.dictation.latencyPreference,
      }) : null;
    }
    if (id === "speechmatics") {
      return apiKey ? createSpeechmaticsSttAdapter({
        apiKey,
        model: model || "enhanced",
        latencyPreference: settings.dictation.latencyPreference,
      }) : null;
    }
    if (id === "soniox") {
      return apiKey ? createSonioxSttAdapter({
        apiKey,
        model: model || "stt-rt-v6",
        recordingModel: recordingModelFor(id, model) ?? "stt-async-v6",
      }) : null;
    }
    if (id === "azure") {
      // The region becomes the host that receives the key: list members only.
      const region = settings.dictation.region;
      return apiKey && isAzureSpeechRegion(region) ? createAzureSttAdapter({ apiKey, region }) : null;
    }
    if (id === "openai-compatible") {
      const stt = settings.stt;
      if (!stt.baseUrl) return null;
      // A service host is sent only a key held for it; the legacy `stt` slot
      // records no host, so it is lent to a custom URL alone.
      const endpoint = listenEndpointKey(voice);
      if (endpoint.vendor && !endpoint.key) return null;
      return createWhisperSttAdapter({
        baseUrl: stt.baseUrl,
        model: model || stt.model || "whisper-1",
        ...(settings.dictation.language && settings.dictation.language !== "auto"
          ? { language: settings.dictation.language }
          : stt.language ? { language: stt.language } : {}),
        ...(endpoint.key ? { apiKey: endpoint.key } : {}),
      });
    }
    return null;
  };

  const routedAdapter = (forRecording: boolean): SttAdapter | null => {
    const settings = voice.get();
    const selected = settings.dictation;

    // A recording always reaches the provider from this server, so a
    // browser-direct live route still has a server engine for recordings.
    if (selected.transport === "direct-browser" && !forRecording) return null;
    const provider = selected.provider;
    const localProvider = provider === "local-nemotron" || provider === "local-parakeet";
    if (selected.transport === "local-worker" && !localProvider) return null;

    const primary = adapterFor(provider, settings, true);
    // The on-host engine of this route: the selected local provider's own, or
    // for a cloud route the family of the saved local model.
    const savedModel = selected.localModel || DEFAULT_LOCAL_MODEL_ID;
    const local = provider === "local-parakeet"
      ? primary
      : localModelAdapter(provider === "local-nemotron"
        ? localModelFor(provider, savedModel)
        : localModelCatalog().find((model) => model.id === savedModel));
    const explicitFallback = selected.fallbackProvider
      ? adapterFor(selected.fallbackProvider, settings, false)
      : null;
    return selectDictationAdapter({
      policy: selected.processingPolicy,
      selectedProvider: selected.provider,
      selected: primary,
      local,
      explicitFallback,
    });
  };

  const record = (line: string): void => console.warn(line);
  const checks = createVoiceChecks({
    voice,
    extensionReady: (id) => providers.get(id)?.available().available === true,
    localModelInstalled: (id) => !!installedLocalModel(id),
    localRuntimeInstalled: () => !!installedLocalRuntime(),
    live: () => routedAdapter(false)?.batchOnly !== true,
  });
  const dictation = createDictationService({
    onFailure: ({ engine, phase, code, status }) => {
      record(failureLine({ role: "listen", provider: engine, phase, ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}) }));
      checks.failed("listen", { ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}) });
    },
    adapter: () => routedAdapter(false),
    batchAdapter: () => routedAdapter(true),
    contextFilter: (context) => {
      const settings = voice.get().dictation;
      if (settings.contextInjection) return context;
      return {
        language: context.language,
        ...(context.localeHints?.length ? { localeHints: context.localeHints } : {}),
      };
    },
    unavailableReason: "selected dictation processing route is unavailable or missing its configured model/runtime/credentials",
  });
  host.services.provide(serverServiceKey<DictationService>("dictation"), dictation);

  let routes: RouteHandler | null = null;
  let localTts: ReturnType<typeof createLocalTts> | null = null;

  // Spoken reminders (`polyth_say`): pending ones live per Space.
  let sayEnabled = false;
  const sayNotices = () => host.services.get(SERVER_VOICE_NOTICES);
  const sayScheduler = createSayScheduler({
    file: (spaceId) =>
      join(host.spaceStorage(host.systemSpaceContext(spaceId)).packageDir(host.pluginId), "spoken-reminders.json"),
    spaceIds: async () =>
      [...new Set((await host.projects.list()).flatMap((project) => project.spaceId ? [project.spaceId] : []))],
    deliver: (job) => deliverSayJob(sayNotices(), job),
  });
  const sayTool = createSayAgentTool({
    scheduler: sayScheduler,
    notices: sayNotices,
    enabled: () => sayEnabled,
    speak: (text, lang) => synthesizeSayClip({
      settings: () => voice.get().tts,
      configured: () => ttsConfigured(voice),
      key: () => ttsKeyOf(voice),
      secret: () => voice.resolveTtsSecret?.(),
      localTts: () => localTts,
      localVoices: localVoiceCatalog,
      voiceDir: (id) => localVoices.path(id),
      runtimeInstalled: () => !!installedLocalRuntime(),
    }, text, lang),
    sessionProject: async (spaceId, sessionId) => {
      try {
        return (await host.forSpace(host.systemSpaceContext(spaceId)).sessions.snapshot(sessionId)).projectId;
      } catch {
        return undefined;
      }
    },
  });
  let capabilities: Disposable[] = [];
  return {
    remoteAccess: DICTATION_REMOTE_ACCESS,
    settings: settingsPage,
    routes: async (request) => routes ? routes(request) : false,
    onEnable() {
      const dictationRoute = dictationRoutes(dictation, () => {
        const { provider, transport, model, language, contextInjection, processingPolicy } = voice.get().dictation;
        return { provider, transport, model, language, contextInjection, processingPolicy };
      });
      const modelRoute = localModelRoutes(localModels, localRuntime);
      const runtimeRoute = localRuntimeRoutes(localRuntime);
      const voiceRoute = voiceRoutes({
        onSpeakFailure: ({ provider, status, code }) => {
          record(failureLine({ role: "speak", provider, phase: "synthesize", ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}) }));
          checks.failed("speak", { ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}) });
        },
        voice,
        providers,
        localModelInstalled: (id) => !!installedLocalModel(id),
        localRuntimeInstalled: () => !!installedLocalRuntime(),
        summarize: async (text, userId) => {
          const model = host.smallModel(userId);
          const runtime = await host.runtimes.forProject("__default__", undefined, model?.harnessId);
          return host.oneShot(runtime, {
            cwd: process.cwd(),
            ...(model ? { model } : {}),
            prompt: [
              "Summarize the following assistant reply for text-to-speech playback.",
              "Keep it under 3 sentences, plain prose, no markdown, no preamble.",
              "", "<reply>", text.slice(0, 24_000), "</reply>",
            ].join("\n"),
          });
        },
      });
      localTts ??= createLocalTts({ runtimeDir: installedLocalRuntime });
      const voicesRoute = localVoiceRoutes({ voices: localVoices, runtime: localRuntime, tts: localTts });
      const guideRoute = voiceGuideRoutes({
        checks,
        voice,
        catalog: voiceCatalog,
        models: localModels,
        voices: localVoices,
        runtime: localRuntime,
        defaultKeyEnv: providerDefaultEnv,
        // The same answer `/api/voice/providers` gives for the selected engine.
        listenReady: () => {
          const selected = voice.get().dictation.provider;
          return providerAvailability(voice, providers, (id) => !!installedLocalModel(id), () => !!installedLocalRuntime())
            .some((provider) => provider.id === selected && provider.available);
        },
      });
      routes ??= async (request) => {
        if (await guideRoute(request)) return true;
        if (await voicesRoute(request)) return true;
        if (await runtimeRoute(request)) return true;
        if (await modelRoute(request)) return true;
        if (await dictationRoute(request)) return true;
        return voiceRoute(request);
      };
      sayEnabled = true;
      const registry = host.services.get(
        serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"),
      );
      if (registry && capabilities.length === 0) capabilities.push(registry.register(host.pluginId, sayTool));
      void sayScheduler.start();
    },
    async onDisable() {
      sayEnabled = false;
      sayScheduler.stop();
      for (const capability of capabilities.toReversed()) await capability.dispose();
      capabilities = [];
      dictation.closeAll();
      (localAdapter as (SttAdapter & { dispose?(): void }) | null)?.dispose?.();
      localAdapter = null;
      localAdapterKey = "";
      localTts?.dispose();
      localTts = null;
      routes = null;
      await Promise.allSettled([
        localVoices.cancelAll(),
        localModels.cancelAll(),
        localRuntime.cancel(),
      ]);
    },
  };
}
