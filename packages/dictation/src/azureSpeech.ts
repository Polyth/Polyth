// Azure Speech recognition over its two SDK-free REST endpoints. Both return
// final text only, so a "live" run buffers PCM in memory and sends it once on
// finalize:
// - short audio (up to 60 s, one stated language):
//   https://learn.microsoft.com/en-us/azure/ai-services/speech-service/rest-speech-to-text-short
// - fast transcription, API 2025-10-15 (longer audio or language detection;
//   under 5 h and 500 MB; some regions only; not part of the free F0 tier):
//   https://learn.microsoft.com/en-us/azure/ai-services/speech-service/fast-transcription-create
//   https://learn.microsoft.com/en-us/rest/api/speechtotext/transcriptions/transcribe?view=rest-speechtotext-2025-10-15
//   https://learn.microsoft.com/en-us/azure/ai-services/speech-service/speech-services-quotas-and-limits
// Both hosts are built from a region of the fixed list, never from free text.
import { isAzureSpeechRegion } from "./azureRegions.ts";
import { DictationError, type DictationContext } from "./providers.ts";
import { postRecording, recordingJson, wavBlob } from "./recordingHttp.ts";
import type { DictationFormat, SttAdapter, SttStream } from "./streaming.ts";
import { pcmToWav } from "./whisper.ts";

/** The short-audio endpoint refuses more than this. */
export const AZURE_SHORT_AUDIO_MAX_SECONDS = 60;
/** Regional host of the short-audio endpoint:
 *  https://learn.microsoft.com/en-us/azure/ai-services/speech-service/get-started-speech-to-text?pivots=programming-language-rest */
const shortAudioUrl = (region: string): string =>
  `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1`;
/** The REST reference gives `https://westus.api.cognitive.microsoft.com` as the
 *  regional form of `{endpoint}`. */
const fastUrl = (region: string): string =>
  `https://${region}.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15`;

/** Regions with fast transcription ("Speech to text" tab, read 2026-11-29):
 *  https://learn.microsoft.com/en-us/azure/ai-services/speech-service/regions?tabs=stt */
const FAST_REGIONS = new Set([
  "australiaeast", "brazilsouth", "canadacentral", "centralindia", "eastus", "eastus2",
  "francecentral", "germanywestcentral", "italynorth", "japaneast", "japanwest",
  "koreacentral", "northcentralus", "northeurope", "southcentralus", "southeastasia",
  "swedencentral", "uksouth", "westeurope", "westus", "westus2", "westus3",
]);

/** Locales listed in both the real-time and the fast transcription tables of
 *  https://learn.microsoft.com/en-us/azure/ai-services/speech-service/language-support?tabs=stt
 *  (read 2026-11-29). */
const LOCALES: readonly string[] = (
  "af-ZA am-ET ar-AE ar-BH ar-DZ ar-EG ar-IL ar-IQ ar-JO ar-KW ar-LB ar-LY ar-MA ar-OM ar-PS ar-QA ar-SA ar-SY ar-TN ar-YE "
  + "as-IN az-AZ bg-BG bho-IN bn-IN bs-BA ca-ES cs-CZ cy-GB da-DK de-AT de-CH de-DE el-GR en-AU en-CA en-GB en-GH en-HK en-IE "
  + "en-IN en-KE en-NG en-NZ en-PH en-SG en-TZ en-US en-ZA es-AR es-BO es-CL es-CO es-CR es-CU es-DO es-EC es-ES es-GQ es-GT "
  + "es-HN es-MX es-NI es-PA es-PE es-PR es-PY es-SV es-US es-UY es-VE et-EE eu-ES fa-IR fi-FI fil-PH fr-BE fr-CA fr-CH fr-FR "
  + "ga-IE gl-ES gu-IN he-IL hi-IN hr-HR hu-HU hy-AM id-ID is-IS it-CH it-IT ja-JP jv-ID ka-GE kk-KZ km-KH kn-IN ko-KR lo-LA "
  + "lt-LT lv-LV mk-MK ml-IN mn-MN mr-IN ms-MY mt-MT my-MM nb-NO ne-NP nl-BE nl-NL or-IN pa-IN pl-PL ps-AF pt-BR pt-PT ro-RO "
  + "ru-RU si-LK sk-SK sl-SI so-SO sq-AL sr-RS sv-SE sw-KE ta-IN te-IN th-TH tr-TR uk-UA ur-IN uz-UZ vi-VN wuu-CN yue-CN "
  + "zh-CN zh-HK zh-TW zu-ZA"
).split(" ");
const LOCALE_BY_KEY = new Map(LOCALES.map((locale) => [locale.toLowerCase(), locale]));

/** The locale a bare language stands for when it has several. */
const DEFAULT_LOCALE: Record<string, string> = {
  ar: "ar-SA", de: "de-DE", en: "en-US", es: "es-ES", fr: "fr-FR", it: "it-IT",
  nl: "nl-NL", pt: "pt-BR", sw: "sw-KE", zh: "zh-CN", no: "nb-NO", tl: "fil-PH",
};

/** The Azure locale for a package language tag (`uk`, `uk-UA`, `en_us`), or
 *  undefined when Azure does not list the language. */
export function azureLocale(tag: string): string | undefined {
  const parts = tag.trim().toLowerCase().split(/[-_]/);
  const base = parts[0] ?? "";
  const region = parts.length > 1 ? parts[parts.length - 1]! : "";
  const exact = region ? LOCALE_BY_KEY.get(`${base}-${region}`) : undefined;
  if (exact) return exact;
  const preferred = DEFAULT_LOCALE[base];
  if (preferred) return preferred;
  return LOCALES.find((locale) => locale.toLowerCase().startsWith(`${base}-`));
}

export interface AzureSttOptions {
  apiKey: string;
  region: string;
  /** Test seam. */
  fetchFn?: typeof fetch;
}

const requestedLanguage = (language: string | undefined, context?: DictationContext): string => {
  const value = (language ?? context?.language ?? "").trim();
  return value.toLowerCase() === "auto" ? "" : value;
};

const phrases = (context?: DictationContext): string[] => {
  if (!context) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...(context.keywords ?? []), ...Object.entries(context.glossary ?? {}).flat()]) {
    const phrase = raw.trim().replace(/\s+/g, " ").slice(0, 96);
    const key = phrase.toLocaleLowerCase();
    if (!phrase || seen.has(key)) continue;
    seen.add(key);
    out.push(phrase);
    // The phrase-list guidance recommends at most 200 phrases:
    // https://learn.microsoft.com/en-us/azure/ai-services/speech-service/improve-accuracy-phrase-list
    if (out.length >= 200) break;
  }
  return out;
};

/** Which endpoint a recording goes to, and in which language(s). */
type Route =
  | { endpoint: "short"; locale: string }
  | { endpoint: "fast"; locales: string[] };

function routeFor(region: string, seconds: number, language: string, context?: DictationContext): Route {
  const short = seconds <= AZURE_SHORT_AUDIO_MAX_SECONDS;
  let locales: string[];
  if (language) {
    const locale = azureLocale(language);
    if (!locale) throw new DictationError("unsupported_language", `Azure Speech does not list the language ${language}`);
    locales = [locale];
  } else {
    // Hints become the candidates of language identification. With none, fast
    // transcription uses its multilingual model, which covers 15 locales
    // (Ukrainian is not among them).
    locales = [...new Set((context?.localeHints ?? []).map(azureLocale).filter((value): value is string => !!value))];
  }
  if (short && locales.length === 1) return { endpoint: "short", locale: locales[0]! };
  if (FAST_REGIONS.has(region)) return { endpoint: "fast", locales };
  throw new DictationError(
    short ? "unsupported_language" : "provider_unavailable",
    short
      ? `Azure Speech in ${region} cannot detect the language; choose one in Settings → Voice`
      : `Azure Speech in ${region} transcribes at most ${AZURE_SHORT_AUDIO_MAX_SECONDS} s; longer recordings need a region with fast transcription`,
  );
}

/** Error bodies of the transcription API (`Error.innerError.code`); the
 *  statuses are listed for the short-audio endpoint. Everything else keeps the
 *  shared status mapping. */
const azureFailure = (status: number, body: string): DictationError | undefined => {
  if (status === 400 && /UnsupportedLanguageCode|InvalidLocale/.test(body)) {
    return new DictationError("unsupported_language", "Azure Speech refused the language (HTTP 400)");
  }
  if (status === 400 && /AudioLengthLimitExceeded|EmptyAudioFile/.test(body)) {
    return new DictationError("audio_format_error", "Azure Speech refused the audio (HTTP 400)");
  }
  return undefined;
};

export function createAzureSttAdapter(options: AzureSttOptions): SttAdapter {
  if (!options.apiKey.trim()) throw new DictationError("invalid_credentials", "Azure Speech key is missing");
  if (!isAzureSpeechRegion(options.region)) {
    throw new DictationError("provider_unavailable", "Azure Speech region is missing or not a known region");
  }
  const { apiKey, region } = options;
  const fetchFn = options.fetchFn ?? fetch;

  const checkFormat = (format: DictationFormat): void => {
    if (format.encoding !== "pcm_s16le" || format.channels !== 1 || format.sampleRate !== 16_000) {
      throw new DictationError("audio_format_error", "Azure Speech adapter expects 16 kHz mono pcm_s16le");
    }
  };

  const transcribe: NonNullable<SttAdapter["transcribe"]> = async ({ audio, format, language, context, signal }) => {
    if (audio.byteLength === 0) return "";
    checkFormat(format);
    const route = routeFor(region, audio.byteLength / (format.sampleRate * 2), requestedLanguage(language, context), context);
    const wav = wavBlob(pcmToWav(audio, format));
    const common = { ...(signal ? { signal } : {}), failure: azureFailure };

    if (route.endpoint === "short") {
      const url = new URL(shortAudioUrl(region));
      url.searchParams.set("language", route.locale);
      url.searchParams.set("format", "simple");
      // Dictation keeps the words as spoken; the default masks some.
      url.searchParams.set("profanity", "raw");
      const raw = await postRecording("Azure Speech", fetchFn, url.toString(), {
        ...common,
        headers: {
          "Ocp-Apim-Subscription-Key": apiKey,
          "Content-Type": "audio/wav; codecs=audio/pcm; samplerate=16000",
          Accept: "application/json",
        },
        body: wav,
      });
      const result = recordingJson<{ RecognitionStatus?: unknown; DisplayText?: unknown }>("Azure Speech", raw);
      switch (result.RecognitionStatus) {
        case "Success": return typeof result.DisplayText === "string" ? result.DisplayText.trim() : "";
        // Silence, noise, or nothing matching the language: no words.
        case "NoMatch":
        case "InitialSilenceTimeout":
        case "BabbleTimeout": return "";
        case "Error": throw new DictationError("provider_unavailable", "Azure Speech could not recognize the audio");
        default: throw new DictationError("protocol_error", "Azure Speech returned no recognition status");
      }
    }

    const terms = phrases(context);
    const form = new FormData();
    form.append("audio", wav, "audio.wav");
    form.append("definition", JSON.stringify({
      locales: route.locales,
      profanityFilterMode: "None",
      ...(terms.length ? { phraseList: { phrases: terms } } : {}),
    }));
    const raw = await postRecording("Azure Speech", fetchFn, fastUrl(region), {
      ...common,
      headers: { "Ocp-Apim-Subscription-Key": apiKey },
      body: form,
    });
    const result = recordingJson<{ combinedPhrases?: unknown }>("Azure Speech", raw);
    if (!Array.isArray(result.combinedPhrases)) {
      throw new DictationError("protocol_error", "Azure Speech returned no transcription");
    }
    return (result.combinedPhrases as { text?: unknown }[])
      .map((phrase) => (typeof phrase?.text === "string" ? phrase.text.trim() : ""))
      .filter(Boolean)
      .join(" ");
  };

  return {
    engine: "azure",
    transcribe,
    createStream({ format, language, context }): SttStream {
      checkFormat(format);
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      let cancelled = false;
      const controller = new AbortController();
      const clear = () => { chunks.length = 0; bytes = 0; };
      return {
        push(pcm) {
          if (cancelled) return;
          // The caller may reuse its buffer after the write.
          chunks.push(new Uint8Array(pcm));
          bytes += pcm.byteLength;
        },
        async finalize() {
          if (cancelled || bytes === 0) return "";
          const audio = new Uint8Array(bytes);
          let at = 0;
          for (const chunk of chunks) { audio.set(chunk, at); at += chunk.byteLength; }
          clear();
          return transcribe({
            audio,
            format,
            ...(language ? { language } : {}),
            ...(context ? { context } : {}),
            signal: controller.signal,
          });
        },
        cancel() {
          cancelled = true;
          clear();
          controller.abort(new DictationError("session_expired", "Dictation was cancelled"));
        },
      };
    },
  };
}
