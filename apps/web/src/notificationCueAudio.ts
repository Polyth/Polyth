// Voice cues: what a phone plays as one notification's sound, built in the
// browser from an optional intro sound and an optional spoken phrase, and
// encoded as the 16-bit mono PCM WAV a phone can play there. iOS accepts only
// WAV/CAF/AIFF and stops a notification sound at 30 s, so everything is
// resampled to `CUE_SAMPLE_RATE`, trimmed of silent ends and cut at
// `CUE_MAX_SECONDS`. The server validates the same limits
// (packages/server/src/notificationSounds.ts).
//
// The intro is a built-in sound synthesized here (no recorded assets, nothing
// to license) or a sound the person uploaded; the phrase is the server voice
// (`api.ttsSpeak`). Both are decoded and mixed client-side, so the phone and
// the push only ever deal with the final clip.
import { COMPLETION_SOUND_URI } from "./assets/completionSound.ts";

export const CUE_SAMPLE_RATE = 24_000;
export const CUE_MAX_SECONDS = 29;
/** Below this level a sample counts as silence when trimming the ends. */
const SILENCE = 0.004;
/** Silence kept at each end so a sound never starts or stops abruptly. */
const PAD_SECONDS = 0.06;
/** Pause between the intro and the phrase. */
const GAP_SECONDS = 0.15;
/** Both parts are brought to this peak so a quiet voice is not lost after a loud chime. */
const PEAK = 0.89;
/** Never boost a part more than this: a near-silent file stays near-silent. */
const MAX_GAIN = 4;

export interface CueClip {
  wav: Uint8Array;
  seconds: number;
}

type OfflineCtor = new (channels: number, length: number, sampleRate: number) => OfflineAudioContext;

function offlineContext(): OfflineCtor {
  const scope = globalThis as unknown as { OfflineAudioContext?: OfflineCtor; webkitOfflineAudioContext?: OfflineCtor };
  const ctor = scope.OfflineAudioContext ?? scope.webkitOfflineAudioContext;
  if (!ctor) throw new Error("This device cannot decode audio");
  return ctor;
}

/** Decodes any clip the platform can decode (MP3, AAC, WAV, Ogg…) into mono
 *  samples at the cue rate, at most `CUE_MAX_SECONDS` long. */
export async function decodeToCueSamples(clip: ArrayBuffer): Promise<Float32Array> {
  const Offline = offlineContext();
  const decoded = await new Offline(1, 1, CUE_SAMPLE_RATE).decodeAudioData(clip.slice(0));
  const frames = Math.max(1, Math.min(Math.ceil(decoded.duration * CUE_SAMPLE_RATE), CUE_MAX_SECONDS * CUE_SAMPLE_RATE));
  // A mono destination down-mixes a stereo clip (speaker interpretation).
  const render = new Offline(1, frames, CUE_SAMPLE_RATE);
  const source = render.createBufferSource();
  source.buffer = decoded;
  source.connect(render.destination);
  source.start();
  return (await render.startRendering()).getChannelData(0).slice();
}

/** Drops leading and trailing silence, keeping a short pad at each end. */
export function trimSilence(samples: Float32Array, rate: number): Float32Array {
  let start = 0;
  while (start < samples.length && Math.abs(samples[start]!) < SILENCE) start++;
  if (start === samples.length) return new Float32Array(0);
  let end = samples.length;
  while (end > start && Math.abs(samples[end - 1]!) < SILENCE) end--;
  const pad = Math.round(PAD_SECONDS * rate);
  return samples.subarray(Math.max(0, start - pad), Math.min(samples.length, end + pad));
}

function normalized(samples: Float32Array): Float32Array {
  let peak = 0;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  if (peak === 0) return samples;
  const gain = Math.min(PEAK / peak, MAX_GAIN);
  return samples.map((value) => value * gain);
}

/** Intro, a short pause, then the phrase; either may be absent. Each part is
 *  trimmed and levelled; a result longer than `CUE_MAX_SECONDS` is cut with a
 *  short fade. Returns empty samples when both parts are silent. */
export function composeCueSamples(parts: { intro?: Float32Array; phrase?: Float32Array }, rate = CUE_SAMPLE_RATE): Float32Array {
  const intro = parts.intro ? normalized(trimSilence(parts.intro, rate)) : new Float32Array(0);
  const phrase = parts.phrase ? normalized(trimSilence(parts.phrase, rate)) : new Float32Array(0);
  const gap = intro.length && phrase.length ? Math.round(GAP_SECONDS * rate) : 0;
  const total = Math.min(intro.length + gap + phrase.length, CUE_MAX_SECONDS * rate);
  const out = new Float32Array(total);
  out.set(intro.subarray(0, total));
  if (phrase.length && intro.length + gap < total) out.set(phrase.subarray(0, total - intro.length - gap), intro.length + gap);
  if (intro.length + gap + phrase.length > total) {
    const fade = Math.min(total, Math.round(0.05 * rate));
    for (let i = 0; i < fade; i++) out[total - 1 - i]! *= i / fade;
  }
  return out;
}

export function cueClipFromSamples(samples: Float32Array, rate = CUE_SAMPLE_RATE): CueClip {
  if (samples.length === 0) throw new Error("The sound is silent");
  return { wav: encodeWav(samples, rate), seconds: samples.length / rate };
}

// ---- built-in intro sounds -------------------------------------------------
// Synthesized from sine partials with exponential decay: small, deterministic
// and the same on every device. `polyth` is the app's own completion ding.

export const BUILTIN_SOUND_IDS = ["chime", "rise", "marimba", "bell", "drop", "alert", "polyth"] as const;
export type BuiltinSoundId = (typeof BUILTIN_SOUND_IDS)[number];
export const builtinIntro = (id: BuiltinSoundId): string => `builtin:${id}`;
export const builtinSoundOf = (intro: string): BuiltinSoundId | undefined => {
  const id = intro.startsWith("builtin:") ? intro.slice("builtin:".length) : "";
  return (BUILTIN_SOUND_IDS as readonly string[]).includes(id) ? id as BuiltinSoundId : undefined;
};

type Partials = ReadonlyArray<readonly [ratio: number, amplitude: number]>;

/** Adds one struck note: `partials` of `freq` (or a glide from `freq` to
 *  `toFreq`), a 4 ms attack, exponential decay and a 12 ms release at the end. */
function note(out: Float32Array, rate: number, at: number, seconds: number, freq: number, partials: Partials, decay: number, toFreq = freq): void {
  const start = Math.round(at * rate);
  const length = Math.min(Math.round(seconds * rate), out.length - start);
  const attack = 0.004 * rate;
  const release = 0.012 * rate;
  const phases = partials.map(() => 0);
  for (let i = 0; i < length; i++) {
    const t = i / rate;
    const f = freq + (toFreq - freq) * Math.min(1, t / seconds);
    const envelope = Math.min(1, i / attack) * Math.exp(-t / decay) * Math.min(1, (length - i) / release);
    let value = 0;
    partials.forEach(([ratio, amplitude], index) => {
      phases[index]! += (2 * Math.PI * f * ratio) / rate;
      value += Math.sin(phases[index]!) * amplitude;
    });
    out[start + i]! += value * envelope;
  }
}

const BELL: Partials = [[1, 1], [2, 0.3], [3, 0.08]];
const SOFT: Partials = [[1, 1], [2, 0.18]];

/** The samples of a synthesized built-in sound (everything but `polyth`). */
export function synthesizeBuiltinSound(id: Exclude<BuiltinSoundId, "polyth">, rate = CUE_SAMPLE_RATE): Float32Array {
  const out = new Float32Array(Math.round(2.4 * rate));
  switch (id) {
    case "chime": // ding-dong
      note(out, rate, 0, 1.1, 1318.5, BELL, 0.35);
      note(out, rate, 0.16, 1.3, 1046.5, BELL, 0.5);
      break;
    case "rise": // three rising notes
      note(out, rate, 0, 0.5, 1046.5, SOFT, 0.16);
      note(out, rate, 0.1, 0.5, 1318.5, SOFT, 0.16);
      note(out, rate, 0.2, 0.8, 1568, SOFT, 0.3);
      break;
    case "marimba":
      note(out, rate, 0, 0.7, 659.25, [[1, 1], [3.9, 0.25], [9.2, 0.06]], 0.22);
      note(out, rate, 0.12, 0.9, 783.99, [[1, 1], [3.9, 0.25], [9.2, 0.06]], 0.28);
      break;
    case "bell": // one low bell with inharmonic partials
      note(out, rate, 0, 2.3, 523.25, [[1, 1], [2.76, 0.45], [5.4, 0.25], [8.93, 0.1]], 0.8);
      break;
    case "drop": // two water drops
      note(out, rate, 0, 0.18, 1500, [[1, 1]], 0.07, 700);
      note(out, rate, 0.15, 0.2, 1800, [[1, 0.7]], 0.08, 900);
      break;
    case "alert": // two short beeps
      note(out, rate, 0, 0.11, 987.77, [[1, 1], [3, 0.25], [5, 0.1]], 0.6);
      note(out, rate, 0.17, 0.11, 987.77, [[1, 1], [3, 0.25], [5, 0.1]], 0.6);
      break;
  }
  return trimSilence(out, rate).slice();
}

function dataUriBytes(uri: string): ArrayBuffer {
  const binary = atob(uri.slice(uri.indexOf(",") + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export async function builtinSoundSamples(id: BuiltinSoundId): Promise<Float32Array> {
  return id === "polyth" ? decodeToCueSamples(dataUriBytes(COMPLETION_SOUND_URI)) : synthesizeBuiltinSound(id);
}

// ---- encoding ---------------------------------------------------------------

/** 16-bit little-endian mono PCM in a canonical 44-byte RIFF/WAVE header. */
export function encodeWav(samples: Float32Array, rate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => { for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i); };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(44 + i * 2, value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff), true);
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// ---- preview ------------------------------------------------------------------
// Preview playback goes through Web Audio, never an HTMLMediaElement: in the
// phone app a media element registers with the OS media session and leaves
// Polyth listed as a now-playing player (see the completion ding in notify.ts).
let previewContext: AudioContext | null = null;
let previewSource: AudioBufferSourceNode | null = null;
let previewEnded: (() => void) | null = null;

export function stopCuePreview(): void {
  const source = previewSource;
  const ended = previewEnded;
  previewSource = null;
  previewEnded = null;
  if (source) {
    source.onended = null;
    try { source.stop(); } catch { /* already ended */ }
  }
  ended?.();
}

function audioContextCtor(): typeof AudioContext | undefined {
  const scope = globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

/** WebKit keeps a context created outside a user gesture suspended, so a
 *  reminder clip arriving later would stay silent. The shell calls this on
 *  every gesture (beside the completion ding's priming in notify.ts). */
export function primeCuePreview(): void {
  const Ctor = audioContextCtor();
  if (!Ctor) return;
  previewContext ??= new Ctor();
  if (previewContext.state !== "running") void previewContext.resume().catch(() => undefined);
}

/** Plays a WAV clip; resolves when it ends or another preview replaces it.
 *  Rejects when audio is still locked (no gesture yet), so a caller can fall
 *  back instead of waiting on a clip that never sounds. */
export async function playCuePreview(wav: ArrayBuffer | Uint8Array): Promise<void> {
  stopCuePreview();
  const Ctor = audioContextCtor();
  if (!Ctor) throw new Error("This device cannot play audio");
  previewContext ??= new Ctor();
  if (previewContext.state !== "running") await previewContext.resume().catch(() => undefined);
  if ((previewContext.state as string) !== "running") throw new Error("Audio is locked until the page is touched");
  const bytes = wav instanceof Uint8Array ? wav : new Uint8Array(wav);
  const buffer = await previewContext.decodeAudioData(bytes.slice().buffer);
  const source = previewContext.createBufferSource();
  source.buffer = buffer;
  source.connect(previewContext.destination);
  stopCuePreview(); // a second preview may have started while this one decoded
  previewSource = source;
  await new Promise<void>((resolve) => {
    previewEnded = resolve;
    source.onended = () => {
      if (previewSource !== source) return;
      previewSource = null;
      previewEnded = null;
      resolve();
    };
    source.start();
  });
}
