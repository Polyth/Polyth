// The microphone reads its route from the person's preferences as well as from
// the server, so a change of the server's engine is mirrored into them.

import { api } from "@polyth/session/web-api";
import {
  VOICE_ENGINE_CHANGED_EVENT,
  type DictationLatencyPreference,
  type DictationProcessingPolicy,
  type DictationProviderId,
  type DictationTransport,
} from "../src/browser.ts";
import { setVoicePrefs } from "./voice.tsx";

export interface ServerDictationSettings {
  provider: DictationProviderId;
  transport: DictationTransport;
  model: string;
  localModel: string;
  language: string;
  contextInjection: boolean;
  processingPolicy: DictationProcessingPolicy;
  fallbackProvider?: DictationProviderId;
  fallbackApiKeyEnv: string;
  /** Compatibility mirror for older servers/clients. */
  cloudFallback: boolean;
  latencyPreference: DictationLatencyPreference;
  apiKeyEnv: string;
  /** Azure Speech: the region of the person's resource. */
  region?: string;
}

export function mirrorDictationPrefs(dictation: ServerDictationSettings): void {
  setVoicePrefs({
    sttEngine: dictation.provider === "web-speech" ? "browser" : "server",
    dictationProvider: dictation.provider,
    dictationTransport: dictation.transport,
    dictationModel: dictation.model || undefined,
    localModel: dictation.localModel || undefined,
    lang: dictation.language || "auto",
    contextInjection: dictation.contextInjection,
    processingPolicy: dictation.processingPolicy,
    fallbackProvider: dictation.fallbackProvider,
    cloudFallback: dictation.cloudFallback,
    latencyPreference: dictation.latencyPreference,
  });
}

/** Tells whoever holds a microphone route to read it again. A new key or a new
 *  service address changes no preference, so the mirror alone would not. */
export function announceEngineChange(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(VOICE_ENGINE_CHANGED_EVENT));
}

/** Reads the engine just saved and mirrors it. A server that does not answer
 *  changes nothing: the microphone asks it again when it starts. */
export async function mirrorServerDictation(): Promise<void> {
  try {
    const settings = await api.voiceSettings() as { dictation?: ServerDictationSettings };
    if (settings.dictation) mirrorDictationPrefs(settings.dictation);
  } catch { /* the saved choice stands; only the local mirror is unchanged */ }
}
