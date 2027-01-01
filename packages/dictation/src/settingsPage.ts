// Voice's settings page for agents: the same routes and limits as the page.
import { accountSettings, type SettingsArea } from "@polyth/plugins";
import { isCloudDictationProvider, providerCatalog } from "./providers.ts";
import { TTS_PROVIDERS } from "./ttsCatalog.ts";

const providers = providerCatalog();
const engineLabels = Object.fromEntries(providers.map(({ id, label }) => [id, label]));
const backupLabels = {
  "": "No backup",
  ...Object.fromEntries(providers.filter(({ id }) => isCloudDictationProvider(id)).map(({ id, label }) => [id, label])),
};
const ttsLabels = Object.fromEntries(TTS_PROVIDERS.map(({ id, label }) => [id, label]));

export const settingsPage: SettingsArea = {
  title: "Voice",
  about: "Dictation and reading aloud: engines, voices, language.",
  words: "voice dictation speech microphone stt tts read aloud language engine audio",
  documents: [
    {
      get: "/api/settings/voice",
      fields: {
        processingPolicy: {
          type: "choice", title: "If it fails",
          at: "dictation/processingPolicy",
          options: {
            "local-only": "Stay on this server",
            "prefer-local": "Use the backup engine",
            "prefer-cloud": "Stop and show an error",
            "auto-fallback": "Switch automatically",
            "browser-fallback": "Use the browser",
          },
          default: "prefer-cloud",
          about: "Where dictation audio may be processed and what happens when the engine fails",
          risks: ["sends"],
        },
        transport: {
          type: "choice", title: "Connection", at: "dictation/transport",
          options: {
            auto: "Automatic",
            "direct-browser": "Directly from the browser",
            "server-proxy": "Through the Polyth server",
          },
          default: "auto",
          about: "How audio reaches the engine",
        },
        provider: {
          type: "choice", title: "Engine", at: "dictation/provider",
          options: engineLabels, default: "elevenlabs",
          about: "Dictation engine: cloud service, local model or browser Web Speech API",
        },
        fallbackProvider: {
          type: "choice", title: "Backup engine", at: "dictation/fallbackProvider",
          options: backupLabels,
          default: "",
          about: "Cloud engine used only when the selected local engine fails under prefer-local or auto-fallback",
        },
        language: {
          type: "text", title: "Spoken language", at: "dictation/language",
          max: 32, default: "auto", example: "en-US", about: "\"auto\" detects the language",
        },
        model: {
          type: "text", title: "Model", at: "dictation/model",
          max: 200, default: "scribe_v2_realtime", example: "scribe_v2_realtime",
        },
        localModel: {
          type: "text", title: "On-device model", at: "dictation/localModel",
          max: 200, default: "nemotron-3.5-streaming-0.6b-560ms", example: "nemotron-3.5-streaming-0.6b-560ms",
        },
        latencyPreference: {
          type: "choice", title: "Priority", at: "dictation/latencyPreference",
          options: { lowest: "Fastest", balanced: "Balanced", quality: "Accurate" },
          default: "lowest",
        },
        contextInjection: {
          type: "switch", title: "Use chat context", at: "dictation/contextInjection",
          default: false,
          risks: ["sends"],
        },
        sttServerUrl: {
          type: "text", title: "Dictation: Server URL", at: "stt/baseUrl",
          max: 1024, pattern: /^(?:https?:\/\/[^\s]*)?$/i, default: "", example: "https://api.groq.com/openai/v1",
          about: "Any OpenAI-compatible speech-to-text server; empty disables the legacy batch endpoint",
        },
        sttModel: {
          type: "text", title: "Dictation: Model", at: "stt/model",
          max: 200, default: "", example: "whisper-large-v3",
        },
        sttLanguage: {
          type: "text", title: "Dictation: Language", at: "stt/language",
          max: 32, default: "", example: "en",
        },
        ttsProvider: {
          type: "choice", title: "Voice service", at: "tts/provider",
          options: ttsLabels, default: "openai-compatible",
        },
        ttsServerUrl: {
          type: "text", title: "Voice service: Server URL", at: "tts/baseUrl",
          max: 1024, pattern: /^(?:https?:\/\/[^\s]*)?$/i, default: "", example: "http://localhost:8880/v1",
          about: "The server URL for the openai-compatible voice service; hosted services use their own endpoint",
        },
        ttsModel: {
          type: "text", title: "Voice service: Model", at: "tts/model",
          max: 200, default: "", example: "kokoro",
        },
        ttsVoice: {
          type: "text", title: "Voice", at: "tts/voice",
          max: 200, default: "", example: "af_heart",
        },
        ttsRegion: {
          type: "text", title: "Region", at: "tts/region",
          max: 32, default: "", example: "us-east-1",
          about: "Service region for Amazon Polly or Azure Speech",
        },
      },
    },
    accountSettings({
      dictation: { type: "switch", title: "Show mic button", default: true },
      ttsEngine: {
        type: "choice", title: "Read-aloud engine",
        options: { local: "Polyth voice", browser: "Browser", server: "Custom server" }, default: "browser",
      },
      lang: { type: "text", title: "Read-aloud engine: Language", max: 32, default: "en-US", example: "en-US" },
      voice: { type: "text", title: "Browser voice", max: 200, default: "", example: "Samantha", about: "Exact speechSynthesis voice name; empty picks the best available" },
      rate: { type: "number", title: "Speed", min: 0.5, max: 2, default: 1 },
      pitch: { type: "number", title: "Pitch", min: 0.5, max: 2, default: 1 },
      volume: { type: "number", title: "Volume", min: 0, max: 1, default: 1 },
      summarize: { type: "switch", title: "Summarize, then read", default: false },
      spokenPunctuation: { type: "switch", title: "Spoken punctuation", default: true },
      onDeviceSpeech: { type: "switch", title: "On-device recognition", default: true },
      dictationMode: {
        type: "choice", title: "Dictation",
        options: { live: "Show the words", record: "Only record" }, default: "live",
      },
    }, "preferences/package.dictation.voice"),
  ],
};
