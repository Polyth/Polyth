// Browser-safe dictation contracts and helpers. Server provider transports and
// local model lifecycle code stay behind the package's default Node entry.
import {
  DEFAULT_DICTATION_PREFERENCES,
  migrateDictationPreferences,
  type DictationLatencyPreference,
  type DictationProcessingPolicy,
  type DictationProviderId,
  type DictationTransport,
} from "./providers.ts";
import { textLanguage } from "./speech.ts";
import { primaryLanguage } from "./voiceCatalog.ts";
import { parseVoiceNeeds, type VoiceNeeds } from "./voiceGuide.ts";

export {
  createDictationService, createChunkBuffer, transcribeRecording,
  DICTATION_FORMAT, DICTATION_RECORDING_LIMITS,
  type DictationFormat, type DictationSessionDto, type DictationSessionMode, type DictationChunkResult,
  type DictationService, type DictationServiceOptions,
  type SttAdapter, type SttStream, type SttTranscribeInput, type ChunkBuffer, type BufferedChunk,
  type DictationTimingDto, type DictationMetricsDto,
} from "./streaming.ts";
export {
  createWhisperSttAdapter, downsampleToPcm16, pcmToWav,
  type WhisperSttOptions,
} from "./whisper.ts";
export {
  DEFAULT_LOCAL_MODEL_ID,
  localModelCatalog,
  type LocalModelDescriptor,
  type LocalModelPreset,
  type LocalModelState,
  type LocalModelStatus,
} from "./localModelCatalog.ts";
export {
  createFailoverSttAdapter,
  type FailoverSttOptions,
} from "./failover.ts";
export { providerToSttAdapter } from "./providerBridge.ts";
export { AZURE_SPEECH_REGIONS, isAzureSpeechRegion } from "./azureRegions.ts";
export {
  selectDictationAdapter,
  type DictationRoutingInput,
} from "./routing.ts";
export * from "./providers.ts";
export * from "./wire.ts";
export * from "./speech.ts";
export * from "./ttsCatalog.ts";
export * from "./voiceCatalog.ts";
export * from "./voiceGuide.ts";

export type VoiceEngine = "browser" | "server";
/** Read aloud: the browser's voices, a built-in voice on the Polyth server
 *  ("local"), or a custom OpenAI-compatible voice server ("server"). */
export type TtsEngine = VoiceEngine | "local";
/** How the composer mic turns speech into text: words while speaking
 *  ("live"), or one recording sent after the mic stops ("record"). */
export type DictationMode = "live" | "record";

/** The voice that reads one language. */
export interface VoiceChoice {
  engine: TtsEngine;
  /** Full tag the voice is asked for, e.g. "uk-UA". */
  lang: string;
  localVoice?: string;
  localSpeaker?: number;
  /** Explicit browser voice name. */
  voice?: string;
}

export interface VoicePrefs {
  /** Show the mic button and allow dictation. */
  dictation: boolean;
  /** @deprecated Automatic playback is disabled; retained for preference migration. */
  tts: boolean;
  /** BCP-47 recognition + speech language, e.g. "en-US". */
  lang: string;
  /** Speech rate 0.5–2. */
  rate: number;
  /** Preferred speechSynthesis voice name. */
  voice?: string;
  /** Compatibility placement switch; provider/transport own new STT routing. */
  sttEngine: VoiceEngine;
  /** Read-aloud engine. */
  ttsEngine: TtsEngine;
  /** Built-in voice id on the Polyth server. */
  localVoice?: string;
  /** Speaker inside a multi-speaker built-in voice. */
  localSpeaker?: number;
  pitch: number;
  volume: number;
  summarize: boolean;
  /** Provider-neutral realtime dictation preferences. */
  dictationProvider: DictationProviderId;
  dictationTransport: DictationTransport;
  dictationModel?: string;
  localModel?: string;
  contextInjection: boolean;
  processingPolicy: DictationProcessingPolicy;
  fallbackProvider?: DictationProviderId;
  /** @deprecated compatibility mirror; processingPolicy owns routing. */
  cloudFallback: boolean;
  latencyPreference: DictationLatencyPreference;
  /** Turn spoken "comma", "period", "new line" into punctuation (English
   *  browser recognition, which does not punctuate by itself). */
  spokenPunctuation: boolean;
  /** Ask the browser recognizer to stay on this device when it can. */
  onDeviceSpeech: boolean;
  /** Live recognition while speaking, or record first and transcribe after
   *  the mic stops. Recording needs the server's recognition engine. */
  dictationMode: DictationMode;
  /** A voice per language the person reads replies in (primary subtag such
   *  as "uk"). A reply is read by the voice for the language it is written
   *  in; a language without an entry uses the settings above. */
  voiceByLanguage?: Record<string, VoiceChoice>;
  /** What the person told the voice guide: their languages, where their voice
   *  may be processed, speed or accuracy. Absent until they answered. */
  needs?: VoiceNeeds;
  /** Revision of the voice list the person last chose from; a newer list may
   *  hold a better choice for them. */
  guideRevision?: number;
}

export const VOICE_PREFS_KEY = "polyth.voice";

/** One microphone owner at a time. Voice mode and the dictation mic live in
 *  separately bundled packages, so they coordinate through this window event:
 *  the owner that starts capturing announces itself and the others stop. */
export const MICROPHONE_CLAIM_EVENT = "polyth:microphone-claim";

/** Announced on the window when the listening engine was switched in this
 *  tab, by whichever package did it. Whoever holds a microphone route re-reads
 *  it: the person may just have stopped their audio going to a service. */
export const VOICE_ENGINE_CHANGED_EVENT = "polyth:voice-engine-changed";

export function claimMicrophone(owner: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(MICROPHONE_CLAIM_EVENT, { detail: { owner } }));
}

export function defaultVoicePrefs(): VoicePrefs {
  return {
    dictation: true,
    tts: false,
    lang: "en-US",
    rate: 1,
    sttEngine: "server",
    ttsEngine: "browser",
    pitch: 1,
    volume: 1,
    summarize: false,
    dictationProvider: DEFAULT_DICTATION_PREFERENCES.provider,
    dictationTransport: DEFAULT_DICTATION_PREFERENCES.transport,
    contextInjection: DEFAULT_DICTATION_PREFERENCES.contextInjection,
    processingPolicy: DEFAULT_DICTATION_PREFERENCES.processingPolicy,
    cloudFallback: DEFAULT_DICTATION_PREFERENCES.cloudFallback,
    latencyPreference: DEFAULT_DICTATION_PREFERENCES.latencyPreference,
    spokenPunctuation: true,
    onDeviceSpeech: true,
    dictationMode: "live",
  };
}

const engineOf = (v: unknown, fallback: VoiceEngine): VoiceEngine =>
  v === "browser" || v === "server" ? v : fallback;

export function parseVoicePrefs(raw: string | null): VoicePrefs {
  const d = defaultVoicePrefs();
  try {
    const data = JSON.parse(raw ?? "") as Partial<VoicePrefs> & Record<string, unknown>;
    const dictation = migrateDictationPreferences({
      ...data,
      provider: data.dictationProvider,
      transport: data.dictationTransport,
      model: data.dictationModel,
      language: data.lang,
    });
    return {
      dictation: typeof data.dictation === "boolean" ? data.dictation : d.dictation,
      tts: typeof data.tts === "boolean" ? data.tts : d.tts,
      lang: typeof data.lang === "string" && data.lang ? data.lang : d.lang,
      rate: typeof data.rate === "number" && data.rate >= 0.5 && data.rate <= 2 ? data.rate : d.rate,
      ...(typeof data.voice === "string" && data.voice ? { voice: data.voice } : {}),
      sttEngine: engineOf(data.sttEngine, d.sttEngine),
      ttsEngine: data.ttsEngine === "local" ? "local" : engineOf(data.ttsEngine, "browser"),
      ...(typeof data.localVoice === "string" && data.localVoice ? { localVoice: data.localVoice } : {}),
      ...(Number.isInteger(data.localSpeaker) ? { localSpeaker: data.localSpeaker } : {}),
      pitch: typeof data.pitch === "number" && data.pitch >= 0.5 && data.pitch <= 2 ? data.pitch : d.pitch,
      volume: typeof data.volume === "number" && data.volume >= 0 && data.volume <= 1 ? data.volume : d.volume,
      summarize: typeof data.summarize === "boolean" ? data.summarize : d.summarize,
      dictationProvider: dictation.provider,
      dictationTransport: dictation.transport,
      ...(dictation.model ? { dictationModel: dictation.model } : {}),
      ...(dictation.localModel ? { localModel: dictation.localModel } : {}),
      contextInjection: dictation.contextInjection,
      processingPolicy: dictation.processingPolicy,
      ...(dictation.fallbackProvider ? { fallbackProvider: dictation.fallbackProvider } : {}),
      cloudFallback: dictation.cloudFallback,
      latencyPreference: dictation.latencyPreference,
      spokenPunctuation: typeof data.spokenPunctuation === "boolean" ? data.spokenPunctuation : d.spokenPunctuation,
      onDeviceSpeech: typeof data.onDeviceSpeech === "boolean" ? data.onDeviceSpeech : d.onDeviceSpeech,
      // Anything but an explicit "record" (older prefs, a newer unknown mode)
      // keeps the live behavior every existing install already has.
      dictationMode: data.dictationMode === "record" ? "record" : d.dictationMode,
      ...voiceByLanguageOf(data.voiceByLanguage),
      ...(typeof data.needs === "object" && data.needs !== null ? { needs: parseVoiceNeeds(data.needs) } : {}),
      ...(typeof data.guideRevision === "number" && Number.isInteger(data.guideRevision) && data.guideRevision > 0
        ? { guideRevision: data.guideRevision }
        : {}),
    };
  } catch {
    return d;
  }
}

const MAX_VOICE_LANGUAGES = 8;

function voiceByLanguageOf(raw: unknown): { voiceByLanguage?: Record<string, VoiceChoice> } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, VoiceChoice> = {};
  for (const [tag, value] of Object.entries(raw as Record<string, unknown>).slice(0, MAX_VOICE_LANGUAGES)) {
    const language = primaryLanguage(tag);
    const choice = value as Partial<VoiceChoice> | null;
    if (!language || typeof choice !== "object" || choice === null) continue;
    const engine = choice.engine === "local" || choice.engine === "server" || choice.engine === "browser" ? choice.engine : null;
    if (!engine || typeof choice.lang !== "string" || !choice.lang || choice.lang.length > 35) continue;
    out[language] = {
      engine,
      lang: choice.lang,
      ...(typeof choice.localVoice === "string" && choice.localVoice ? { localVoice: choice.localVoice.slice(0, 80) } : {}),
      ...(Number.isInteger(choice.localSpeaker) ? { localSpeaker: choice.localSpeaker } : {}),
      ...(typeof choice.voice === "string" && choice.voice ? { voice: choice.voice.slice(0, 120) } : {}),
    };
  }
  return Object.keys(out).length > 0 ? { voiceByLanguage: out } : {};
}

/** The voice a text is read with: the one for the language it is written in
 *  when the person has a voice per language, otherwise their one voice. */
export function speechChoiceFor(
  prefs: Pick<VoicePrefs, "ttsEngine" | "lang" | "localVoice" | "localSpeaker" | "voice" | "voiceByLanguage">,
  text?: string,
): VoiceChoice {
  const byLanguage = prefs.voiceByLanguage;
  if (text && byLanguage) {
    const language = textLanguage(text, Object.keys(byLanguage));
    const choice = language ? byLanguage[language] : undefined;
    if (choice) return choice;
  }
  return {
    engine: prefs.ttsEngine,
    lang: prefs.lang,
    ...(prefs.localVoice ? { localVoice: prefs.localVoice } : {}),
    ...(prefs.localSpeaker !== undefined ? { localSpeaker: prefs.localSpeaker } : {}),
    ...(prefs.voice ? { voice: prefs.voice } : {}),
  };
}

export function serializeVoicePrefs(p: VoicePrefs): string {
  return JSON.stringify(p);
}

/** Append a finalized recognition chunk with sane single-space joining. */
export function mergeTranscript(current: string, chunk: string): string {
  const next = chunk.trim();
  if (!next) return current;
  if (!current) return next;
  return `${current.trimEnd()} ${next}`;
}

/** Strip markdown noise so read-aloud doesn't spell out syntax. */
export function speakableText(markdown: string, maxChars = 2000): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, " code block omitted. ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " image ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>#|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/** Resolve only the assistant event whose action the user pressed. Keeping
 * this selection exact prevents a delayed click from reading a newer reply. */
export function assistantReplyTextAt(
  events: readonly { seq: number; type: string; data: unknown }[],
  eventSeq: number,
): string {
  const event = events.find((candidate) =>
    candidate.seq === eventSeq && candidate.type === "assistant/message");
  if (!event || !event.data || typeof event.data !== "object" || Array.isArray(event.data)) return "";
  return speakableText(String((event.data as { text?: unknown }).text ?? ""));
}

interface SpeechWindowLike {
  SpeechRecognition?: unknown;
  webkitSpeechRecognition?: unknown;
  speechSynthesis?: unknown;
}

export function speechSupport(w: unknown): { stt: boolean; tts: boolean } {
  const win = (w ?? {}) as SpeechWindowLike;
  return {
    stt: typeof win.SpeechRecognition === "function" || typeof win.webkitSpeechRecognition === "function",
    tts: typeof win.speechSynthesis === "object" && win.speechSynthesis !== null,
  };
}

export function recognitionCtor(w: unknown): (new () => SpeechRecognitionLike) | null {
  const win = (w ?? {}) as SpeechWindowLike;
  const ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
  return typeof ctor === "function" ? (ctor as new () => SpeechRecognitionLike) : null;
}

export type OnDeviceSpeechAvailability = "available" | "downloadable" | "downloading" | "unavailable";

interface OnDeviceRecognitionStatics {
  available?(options: { langs: string[]; processLocally: boolean }): Promise<string>;
  install?(options: { langs: string[]; processLocally: boolean }): Promise<boolean>;
}

/** True inside an Android System WebView (the Polyth Android app's shell).
 *  Android WebView exposes the `SpeechRecognition` constructor and its
 *  on-device statics, but the browser process registers no binder for
 *  `media.mojom.OnDeviceSpeechRecognition`: calling `available()`/`install()`
 *  there is a bad IPC, Chromium kills the renderer and Android then kills the
 *  host app. The user agent is the only signal before touching the API: the
 *  `; wv)` token, or Android's legacy `Version/4.0 Chrome/` WebView form.
 *  Plain Chrome for Android has neither. */
export function embeddedWebView(w: unknown): boolean {
  const ua = ((w ?? {}) as { navigator?: { userAgent?: unknown } }).navigator?.userAgent;
  if (typeof ua !== "string" || !/\bAndroid\b/.test(ua)) return false;
  return /;\s*wv\)/.test(ua) || /\bVersion\/\d+(?:\.\d+)*\s+Chrome\//.test(ua);
}

/** On-device availability of browser speech recognition for `lang`
 *  (`SpeechRecognition.available`, on-device Web Speech). Browsers without the API, or
 *  that throw for the tag, report "unavailable" — never a guess. An embedded
 *  Android WebView is "unavailable" without calling the API at all (see
 *  `embeddedWebView`). */
export async function onDeviceSpeechAvailability(w: unknown, lang: string): Promise<OnDeviceSpeechAvailability> {
  if (embeddedWebView(w)) return "unavailable";
  const ctor = recognitionCtor(w) as unknown as OnDeviceRecognitionStatics | null;
  if (!ctor || typeof ctor.available !== "function" || !lang || lang === "auto") return "unavailable";
  try {
    const result = await ctor.available({ langs: [lang], processLocally: true });
    return result === "available" || result === "downloadable" || result === "downloading" ? result : "unavailable";
  } catch {
    return "unavailable";
  }
}

/** Download the on-device recognizer for `lang`. Must run from a user gesture.
 *  Never called inside an embedded Android WebView (see `embeddedWebView`). */
export async function installOnDeviceSpeech(w: unknown, lang: string): Promise<boolean> {
  if (embeddedWebView(w)) return false;
  const ctor = recognitionCtor(w) as unknown as OnDeviceRecognitionStatics | null;
  if (!ctor || typeof ctor.install !== "function" || !lang || lang === "auto") return false;
  try {
    return await ctor.install({ langs: [lang], processLocally: true });
  } catch {
    return false;
  }
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  /** On-device Web Speech: keep audio and transcript on the device. */
  processLocally?: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
  onend: (() => void) | null;
}
