// Server routes of the voice guide: what this installation has, which offer is
// in use, and applying an offer in one step. Applying is the same kind of
// change as saving Settings → Voice and stays on the server's own screen;
// reading the guide is safe for a paired device (it names no endpoint, key
// variable or key).
//
// A region is accepted only from the offer's own list (which the parser holds
// to the code's list), because it becomes part of the host that receives the
// key. A key is never copied from one slot to another.
//
// A key is bound to the place it was typed for. Several offers share the
// OpenAI-compatible adapter and therefore one key slot, so switching that
// adapter to another host forgets the typed key, and the environment variable
// an offer may fall back to is the one named for its own host.

import { totalmem } from "node:os";
import type { RouteHandler } from "@polyth/contracts";
import { isAzureSpeechRegion } from "./azureRegions.ts";
import { providerCapabilities, type DictationProviderId } from "./providers.ts";
import type { LocalArchiveStatus, LocalModelManager } from "./localModels.ts";
import type { LocalRuntimeManager } from "./localRuntime.ts";
import type { LocalVoiceDescriptor } from "./localVoiceCatalog.ts";
import { ttsProviderInfo, type TtsProviderId } from "./ttsCatalog.ts";
import {
  voiceVendor,
  type VoiceCatalog,
  type VoiceListenApply,
  type VoiceOffer,
  type VoiceSpeakApply,
} from "./voiceCatalog.ts";
import type { VoiceCatalogStore } from "./voiceCatalogStore.ts";
import {
  languagesFromTags,
  matchListenOffer,
  type VoiceGuideDownload,
  type VoiceGuidePrefs,
  type VoiceGuideView,
  type VoiceRegions,
} from "./voiceGuide.ts";
import { createVoiceUsage, type VoiceUsageKeys } from "./voiceUsage.ts";
import { VOICE_ENDPOINT_KEY_ENV, type VoiceChecks, type VoiceRole } from "./voiceHealth.ts";

export type { VoiceGuideDownload, VoiceGuidePrefs, VoiceGuideView } from "./voiceGuide.ts";

export { VOICE_ENDPOINT_KEY_ENV };

/** For a server on this computer: a name no environment defines, so the
 *  adapter's default (`OPENAI_API_KEY`) is not sent to whatever listens there. */
const NO_KEY_ENV = "POLYTH_VOICE_NO_KEY";

const REGIONS: Readonly<Record<string, string>> = {
  ar: "ar-SA", bg: "bg-BG", cs: "cs-CZ", da: "da-DK", de: "de-DE", el: "el-GR", en: "en-US", es: "es-ES",
  fi: "fi-FI", fr: "fr-FR", he: "he-IL", hi: "hi-IN", hu: "hu-HU", it: "it-IT", ja: "ja-JP", ko: "ko-KR",
  nl: "nl-NL", pl: "pl-PL", pt: "pt-BR", ro: "ro-RO", sk: "sk-SK", sv: "sv-SE", tr: "tr-TR", uk: "uk-UA",
  vi: "vi-VN", zh: "zh-CN",
};

interface GuideSettings {
  stt: { baseUrl: string; model: string; language: string; apiKeyEnv: string };
  tts: { provider?: TtsProviderId; baseUrl: string; model: string; voice: string; apiKeyEnv: string; secretKeyEnv?: string; region?: string };
  dictation: { provider: DictationProviderId; model: string; localModel: string; language: string; apiKeyEnv: string; fallbackProvider?: DictationProviderId; region?: string };
}

/** The key resolvers are what usage reading needs; without them it answers
 *  `no-key`. */
interface GuideVoiceService extends Partial<Pick<VoiceUsageKeys, "resolveKey" | "resolveDictationProviderKey">> {
  get(): GuideSettings;
  put(next: unknown): GuideSettings;
  storedKeys?(): string[];
}

type VoiceStatus = LocalArchiveStatus<LocalVoiceDescriptor>;

interface VoiceGuideDeps {
  voice: GuideVoiceService;
  catalog: VoiceCatalogStore;
  models: Pick<LocalModelManager, "list" | "status" | "download">;
  voices: Pick<LocalModelManager<LocalVoiceDescriptor, VoiceStatus>, "list" | "status" | "download">;
  runtime: Pick<LocalRuntimeManager, "status" | "download">;
  /** The variable a provider's key is read from when none was typed. */
  defaultKeyEnv: (provider: DictationProviderId) => string;
  /** Whether the recognition engine the server has selected can run now. */
  listenReady: () => boolean;
  /** What is known to be wrong with the chosen services, and the free probe. */
  checks?: VoiceChecks;
  env?: Record<string, string | undefined>;
  memoryMb?: () => number;
  /** What usage readers call the vendor with, and their clock. */
  fetchFn?: typeof fetch;
  now?: () => number;
}

const coded = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const hostOf = (baseUrl: string | undefined): string => {
  if (!baseUrl) return "";
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return "";
  }
};

const regioned = (language: string): string => REGIONS[language] ?? language;

/** One language is named to the engine; several are left to its own detection
 *  when it has one, otherwise the main language is named. */
const listenLanguage = (offer: VoiceOffer, languages: readonly string[]): string => {
  const main = languages[0];
  if (!main) return "auto";
  if (languages.length > 1 && offer.autoLanguage) return "auto";
  return regioned(main);
};

export function voiceGuideRoutes(deps: VoiceGuideDeps): RouteHandler {
  const env = deps.env ?? process.env;
  const memoryMb = deps.memoryMb ?? (() => Math.round(totalmem() / 2 ** 20));
  const stored = (): Set<string> => new Set(deps.voice.storedKeys?.() ?? []);
  const inEnv = (name: string | undefined): boolean => !!name && !!env[name];

  const keyed = (offer: VoiceOffer, settings: GuideSettings, slots: Set<string>): boolean => {
    if (!offer.needs.key) return false;
    if (offer.apply.kind === "listen") {
      const provider = offer.apply.provider;
      if (provider !== "openai-compatible") return slots.has(`dictation:${provider}`) || inEnv(deps.defaultKeyEnv(provider));
      const host = hostOf(offer.apply.baseUrl);
      const typedHere = slots.has("dictation:openai-compatible") && hostOf(settings.stt.baseUrl) === host;
      return typedHere || inEnv(VOICE_ENDPOINT_KEY_ENV[host]);
    }
    const provider = offer.apply.provider;
    if (!provider) return false;
    if (provider === "openai-compatible") {
      return slots.has("tts:openai-compatible") && hostOf(settings.tts.baseUrl) === hostOf(offer.apply.baseUrl);
    }
    const info = ttsProviderInfo(provider);
    const key = slots.has(`tts:${provider}`) || inEnv(info.defaultApiKeyEnv);
    const secret = !info.needsSecret || slots.has(`tts-secret:${provider}`) || inEnv(info.defaultSecretKeyEnv);
    return key && secret;
  };

  /** The Azure region each role has now. The text-to-speech field is shared
   *  with other services, so it counts only while Azure is the voice. */
  const regionNames = (settings: GuideSettings): { listen?: string; speak?: string } => ({
    ...(isAzureSpeechRegion(settings.dictation.region) ? { listen: settings.dictation.region } : {}),
    ...(settings.tts.provider === "azure" && isAzureSpeechRegion(settings.tts.region) ? { speak: settings.tts.region } : {}),
  });
  /** What the guide says about them: held or not, never which. */
  const heldRegions = (settings: GuideSettings): VoiceRegions => {
    const names = regionNames(settings);
    return { ...(names.listen ? { listen: true } : {}), ...(names.speak ? { speak: true } : {}) };
  };

  /** The region to write when an offer is applied: the one asked for, else the
   *  one this role has, else the other role's. Nothing for an offer without one. */
  const regionFor = (offer: VoiceOffer, asked: string | undefined): string | undefined => {
    const options = offer.needs.region?.options;
    if (!options) return undefined;
    if (asked !== undefined) return asked;
    const held = regionNames(deps.voice.get());
    const other = offer.role === "listen" ? held.speak : held.listen;
    return [held[offer.role], other].find((region) => region !== undefined && options.includes(region));
  };

  const usage = createVoiceUsage({
    keys: {
      get: () => deps.voice.get(),
      resolveKey: (section) => deps.voice.resolveKey?.(section),
      resolveDictationProviderKey: (provider) => deps.voice.resolveDictationProviderKey?.(provider),
    },
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });

  const speakServerOffer = (catalog: VoiceCatalog, settings: GuideSettings): string | null => {
    const provider = settings.tts.provider ?? "openai-compatible";
    let loose: string | null = null;
    for (const offer of catalog.offers) {
      const apply = offer.apply;
      if (apply.kind !== "speak" || apply.engine !== "server" || apply.provider !== provider) continue;
      if (provider === "openai-compatible" && hostOf(apply.baseUrl) !== hostOf(settings.tts.baseUrl)) continue;
      if (apply.model && apply.model === settings.tts.model) return offer.id;
      loose ??= offer.id;
    }
    return loose;
  };

  const view = async (): Promise<VoiceGuideView> => {
    const { catalog, source, checkedAt } = deps.catalog.current();
    const settings = deps.voice.get();
    const slots = stored();
    const [runtime, models, voices] = await Promise.all([deps.runtime.status(), deps.models.list(), deps.voices.list()]);
    const downloads: VoiceGuideDownload[] = [];
    if (runtime.state === "downloading" || runtime.state === "failed") {
      downloads.push({
        kind: "runtime", id: runtime.version, state: runtime.state,
        downloadedBytes: runtime.downloadedBytes, totalBytes: runtime.totalBytes ?? 0,
        ...(runtime.error ? { error: runtime.error } : {}),
      });
    }
    const pending = (kind: "model" | "voice", rows: readonly { id: string; state: string; downloadedBytes: number; totalBytes: number; error?: string }[]) => {
      for (const row of rows) {
        if (row.state !== "downloading" && row.state !== "failed") continue;
        downloads.push({
          kind, id: row.id, state: row.state, downloadedBytes: row.downloadedBytes, totalBytes: row.totalBytes,
          ...(row.error ? { error: row.error } : {}),
        });
      }
    };
    pending("model", models);
    pending("voice", voices);
    const dictation = settings.dictation;
    const listenIssue = deps.checks?.listenIssue();
        const speakServer = speakServerOffer(catalog, settings);
    const speakIssue = speakServer ? deps.checks?.speakIssue() : undefined;
    const listen = matchListenOffer(catalog, {
      provider: dictation.provider,
      model: dictation.model,
      ...(dictation.provider === "openai-compatible" ? { baseUrl: settings.stt.baseUrl } : {}),
      ...(providerCapabilities(dictation.provider)?.localModelDownloadRequired ? { localModel: dictation.localModel } : {}),
    });
    return {
      catalog,
      source,
      checkedAt,
      environment: {
        runtime: runtime.state === "installed" ? "ready" : runtime.state === "unsupported" ? "unsupported" : "available",
        memoryMb: memoryMb(),
        keyed: catalog.offers.filter((offer) => keyed(offer, settings, slots)).map((offer) => offer.id),
        installedModels: models.filter((model) => model.state === "installed").map((model) => model.id),
        installedVoices: voices.filter((voice) => voice.state === "installed").map((voice) => voice.id),
        regions: heldRegions(settings),
      },
      selection: {
        listen: listen?.id ?? null,
        listenLabel: listen?.label ?? providerCapabilities(dictation.provider)?.label ?? dictation.provider,
        listenReady: deps.listenReady() && !listenIssue,
        ...(listenIssue ? { listenIssue } : {}),
        ...(speakIssue ? { speakIssue } : {}),
        listenLive: deps.checks?.listenLive() ?? true,
        speakServer,
      },
      downloads,
    };
  };

  const ensureRuntime = async (): Promise<void> => {
    const status = await deps.runtime.status();
    if (status.state === "unsupported") throw coded("unavailable", "This computer cannot run local speech models.");
    // Asked for by the person in this request; never at boot or on a first microphone press.
    if (status.state !== "installed" && status.state !== "downloading") void deps.runtime.download().catch(() => {});
  };

  const ensureArchive = async (manager: Pick<LocalModelManager, "status" | "download"> | VoiceGuideDeps["voices"], id: string): Promise<void> => {
    const status = await manager.status(id);
    if (status.state !== "installed" && status.state !== "downloading") void manager.download(id).catch(() => {});
  };

  const applyListen = async (offer: VoiceOffer, apply: VoiceListenApply, languages: readonly string[], key: string, region: string | undefined): Promise<void> => {
    const settings = deps.voice.get();
    const keys: Record<string, string | null> = {};
    const local = providerCapabilities(apply.provider)?.local === true;
    const kept = { ...settings.dictation };
    delete kept.fallbackProvider;
    const dictation: Record<string, unknown> = {
      ...kept,
      provider: apply.provider,
      transport: "auto",
      model: apply.model ?? "",
      language: listenLanguage(offer, languages),
      // A ready-made choice routes plainly: local stays local, a service is
      // used as chosen, and nothing falls back anywhere by itself.
      processingPolicy: apply.provider === "web-speech" ? "browser-fallback" : local ? "local-only" : "prefer-cloud",
      fallbackApiKeyEnv: "",
      cloudFallback: false,
      apiKeyEnv: local ? "" : deps.defaultKeyEnv(apply.provider),
      ...(apply.localModel ? { localModel: apply.localModel } : {}),
      ...(region ? { region } : {}),
    };
    let stt = settings.stt;
    if (apply.provider === "openai-compatible") {
      const host = hostOf(apply.baseUrl);
      dictation.apiKeyEnv = VOICE_ENDPOINT_KEY_ENV[host] ?? NO_KEY_ENV;
      if (hostOf(settings.stt.baseUrl) !== host) {
        keys["dictation:openai-compatible"] = null;
        keys.stt = null;
      }
      stt = { ...settings.stt, baseUrl: apply.baseUrl ?? "", model: apply.model ?? "", apiKeyEnv: "" };
    }
    if (key) {
      if (!offer.needs.key) throw coded("invalid-input", "This choice does not take a key.");
      keys[offer.needs.key.slot] = key;
    }
    if (apply.localModel) await ensureRuntime();
    deps.voice.put({ ...settings, stt, dictation, keys });
    if (apply.localModel) await ensureArchive(deps.models, apply.localModel);
  };

  const applySpeak = async (offer: VoiceOffer, apply: VoiceSpeakApply, languages: readonly string[], key: string, region: string | undefined): Promise<VoiceGuidePrefs> => {
    const main = languages[0];
    // The person's own preference: this voice reads each language it was taken for.
    const choices = (voiceFor: (language: string) => string | undefined = () => undefined): VoiceGuidePrefs => ({
      voiceByLanguage: Object.fromEntries(languages.map((language) => {
        const localVoice = voiceFor(language);
        return [language, { engine: apply.engine, lang: regioned(language), ...(localVoice ? { localVoice } : {}) }];
      })),
    });
    if (apply.engine === "browser") {
      if (key) throw coded("invalid-input", "This choice does not take a key.");
      return choices();
    }
    if (apply.engine === "local") {
      if (key) throw coded("invalid-input", "This choice does not take a key.");
      const voices = apply.localVoices ?? {};
      const fallback = Object.values(voices)[0];
      if (!fallback) throw coded("invalid-input", "This choice has no voice.");
      const voiceFor = (language: string): string => voices[language] ?? fallback;
      await ensureRuntime();
      for (const id of new Set(languages.length > 0 ? languages.map(voiceFor) : [fallback])) await ensureArchive(deps.voices, id);
      return choices(voiceFor);
    }
    const provider = apply.provider;
    if (!provider) throw coded("invalid-input", "This choice names no voice service.");
    const settings = deps.voice.get();
    const info = ttsProviderInfo(provider);
    const keys: Record<string, string | null> = {};
    if (provider === "openai-compatible" && hostOf(settings.tts.baseUrl) !== hostOf(apply.baseUrl)) {
      keys["tts:openai-compatible"] = null;
    }
    if (key) {
      if (!offer.needs.key) throw coded("invalid-input", "This choice does not take a key.");
      keys[offer.needs.key.slot] = key;
    }
    const same = settings.tts.provider === provider;
    deps.voice.put({
      ...settings,
      tts: {
        provider,
        baseUrl: apply.baseUrl ?? "",
        model: apply.model ?? info.defaultModel,
        // A voice named for the main language first; a person's own voice for
        // the same service is kept when the offer names none.
        voice: (main ? apply.voices?.[main] : undefined) ?? apply.voice
          ?? (same && settings.tts.voice ? settings.tts.voice : info.defaultVoice),
        apiKeyEnv: info.defaultApiKeyEnv,
        secretKeyEnv: info.defaultSecretKeyEnv,
        region: region || (same && settings.tts.region) || info.defaultRegion,
      },
      keys,
    });
    return choices();
  };

  const failure = (error: unknown): { status: number; body: { error: string; message: string } } => {
    const failed = error as Error & { code?: string };
    const status = failed.code === "invalid-input" ? 400
      : failed.code === "not-found" ? 404
        : failed.code === "unavailable" ? 503
          : failed.code === "network_error" ? 502
            : 500;
    return { status, body: { error: failed.code ?? "failed", message: failed.message } };
  };

  return async (request) => {
    const { path, method, json } = request;
    if (!path.startsWith("/api/voice/guide")) return false;
    try {
      if (path === "/api/voice/guide" && method === "GET") {
        json(200, await view());
        return true;
      }
      if (path === "/api/voice/guide/usage" && method === "GET") {
        const vendor = request.url.searchParams.get("vendor") ?? "";
        if (!/^[a-z0-9-]{1,40}$/.test(vendor)) throw coded("invalid-input", "Name a vendor.");
        const reader = voiceVendor(deps.catalog.current().catalog, vendor)?.usage;
        json(200, reader ? { vendor, ...(await usage.read(reader)) } : { vendor, state: "none" });
        return true;
      }
      if (path === "/api/voice/guide/check" && method === "POST") {
        const body = (await request.body()) as Record<string, unknown> | null;
        const role = body?.role;
        if (role !== "listen" && role !== "speak") throw coded("invalid-input", "Name a role: listen or speak.");
        await deps.checks?.check(role as VoiceRole);
        json(200, await view());
        return true;
      }
      if (path === "/api/voice/guide/refresh" && method === "POST") {
        try {
          await deps.catalog.refresh();
        } catch (error) {
          // A list the server could not read is the far end's fault, like one it could not reach.
          const { body } = failure(error);
          json(502, body);
          return true;
        }
        json(200, await view());
        return true;
      }
      if (path === "/api/voice/guide/apply" && method === "POST") {
        const body = (await request.body()) as Record<string, unknown> | null;
        const id = typeof body?.offer === "string" ? body.offer : "";
        const offer = deps.catalog.current().catalog.offers.find((entry) => entry.id === id);
        if (!offer || offer.status === "retired") throw coded("not-found", "This choice is no longer in the list.");
        const languages = Array.isArray(body?.languages)
          ? languagesFromTags(body.languages.filter((entry): entry is string => typeof entry === "string"))
          : [];
        const key = typeof body?.key === "string" ? body.key.trim() : "";
        const asked = body?.region;
        // Refused here, before anything is downloaded or saved.
        if (asked !== undefined && !(typeof asked === "string" && offer.needs.region?.options.includes(asked))) {
          throw coded("invalid-input", offer.needs.region ? "That region is not one this choice offers." : "This choice does not take a region.");
        }
        const region = regionFor(offer, asked as string | undefined);
        let prefs: VoiceGuidePrefs = {};
        if (offer.apply.kind === "listen") await applyListen(offer, offer.apply, languages, key, region);
        else prefs = await applySpeak(offer, offer.apply, languages, key, region);
        // A key just saved is tried at once, free, so a wrong one shows now.
        if (key) await deps.checks?.check(offer.apply.kind === "listen" ? "listen" : "speak", { force: true }).catch(() => {});
        json(200, { ...(await view()), prefs });
        return true;
      }
      return false;
    } catch (error) {
      const { status, body } = failure(error);
      json(status, body);
      return true;
    }
  };
}
