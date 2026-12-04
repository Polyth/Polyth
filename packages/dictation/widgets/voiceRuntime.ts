// Browser voice runtime for other packages (voice mode). Each package is its
// own bundle, so these are the transports and speech output, not shared
// state: coordination between bundles goes through the window claim events
// (`MICROPHONE_CLAIM_EVENT`, `SPEECH_CLAIM_EVENT`).
export { startPcm16Capture, pcm16Rms, type Pcm16Capture, type Pcm16CaptureOptions } from "./audioCapture.ts";
export { startStreamingDictation, type StreamingDictation } from "./dictationClient.ts";
export { canStartDirectProvider, startDirectProvider, type DirectProviderOptions } from "./directProviders.ts";
export {
  SPEECH_CLAIM_EVENT,
  createSpeechOutput,
  primeSpeechOutput,
  speechAudioContext,
  type SpeechChunkKind,
  type SpeechEnqueueOptions,
  type SpeechOutput,
  type SpeechOutputEngine,
  type SpeechOutputEvents,
  type SpeechOutputSettings,
} from "./speechOutput.ts";
// The voice guide, for a package that shows or switches the engine in use
// (the voice window names who listens and where the audio goes).
export {
  VoiceGuideError,
  applyVoiceOffer,
  canConfigureVoice,
  loadVoiceGuide,
  loadVoiceUsage,
  planVoice,
  readDeviceFacts,
  suggestedNeeds,
  type VoiceDeviceFacts,
} from "./voiceGuideClient.ts";
// The line a role draws on the Voice landing, for a package that adds its
// part there through the `settings.voice.sections` slot.
export { RoleLine, type RoleProgress } from "./voiceRoleLine.tsx";
// The thread those lines stand on, for a page that draws its own stations
// (voice mode's Conversation).
export { Station, Thread, type StationProps } from "./voiceStation.tsx";
