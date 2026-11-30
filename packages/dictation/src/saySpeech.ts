// The clip of a spoken reminder: the configured server voice when it streams
// PCM, else a built-in voice installed on this server, else none. The result is
// always what a phone can play from a notification: short, level, 16-bit mono
// WAV within the host's one-off clip limits.
import { ttsProviderInfo, type TtsProviderId } from "./ttsCatalog.ts";
import { streamsPcm, synthesizeSpeechStream } from "./ttsProviders.ts";
import type { LocalTts } from "./localTts.ts";
import type { LocalVoiceDescriptor, LocalVoiceQuality } from "./localVoiceCatalog.ts";

export const SAY_MAX_CLIP_SECONDS = 29;
const SAY_MAX_CLIP_BYTES = 2 * 1024 * 1024;
const FADE_SECONDS = 0.05;
const PEAK = 0.89;
const TIMEOUT_MS = 30_000;
const WAV_HEADER_BYTES = 44;

/** Mono 16-bit little-endian PCM. */
export interface PcmAudio {
  pcm: Buffer;
  sampleRate: number;
}

export function wavFromPcm({ pcm, sampleRate }: PcmAudio): Buffer {
  const bytes = pcm.length - (pcm.length % 2);
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + bytes, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(bytes, 40);
  return Buffer.concat([header, pcm.subarray(0, bytes)]);
}

/** The samples of a 16-bit mono PCM WAV; undefined for any other shape. */
export function pcmFromWav(wav: Buffer): PcmAudio | undefined {
  if (wav.length < 12 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") return undefined;
  let sampleRate = 0;
  for (let at = 12; at + 8 <= wav.length;) {
    const id = wav.toString("ascii", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > wav.length) return undefined;
      if (wav.readUInt16LE(body) !== 1 || wav.readUInt16LE(body + 2) !== 1 || wav.readUInt16LE(body + 14) !== 16) return undefined;
      sampleRate = wav.readUInt32LE(body + 4);
    } else if (id === "data") {
      return sampleRate ? { pcm: wav.subarray(body, Math.min(wav.length, body + size)), sampleRate } : undefined;
    }
    at = body + size + (size % 2);
  }
  return undefined;
}

/** Cuts at 29 s with a 50 ms fade, halves the rate of a clip that would exceed
 *  the host's byte limit, and levels the peak. Undefined for silence. */
export function finishClip(audio: PcmAudio): Buffer | undefined {
  let rate = audio.sampleRate;
  const total = Math.floor(audio.pcm.length / 2);
  const limit = Math.floor(SAY_MAX_CLIP_SECONDS * rate);
  const cut = total > limit;
  let samples = new Float64Array(Math.min(total, limit));
  for (let i = 0; i < samples.length; i++) samples[i] = audio.pcm.readInt16LE(i * 2);
  if (cut) {
    const fade = Math.min(samples.length, Math.round(FADE_SECONDS * rate));
    for (let i = 0; i < fade; i++) samples[samples.length - 1 - i]! *= i / fade;
  }
  while (WAV_HEADER_BYTES + samples.length * 2 > SAY_MAX_CLIP_BYTES && rate % 2 === 0 && rate / 2 >= 8_000) {
    const half = new Float64Array(Math.floor(samples.length / 2));
    for (let i = 0; i < half.length; i++) half[i] = (samples[i * 2]! + samples[i * 2 + 1]!) / 2;
    samples = half;
    rate /= 2;
  }
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  if (peak === 0) return undefined;
  const gain = (PEAK * 32767) / peak;
  const pcm = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) pcm.writeInt16LE(Math.round(samples[i]! * gain), i * 2);
  return wavFromPcm({ pcm, sampleRate: rate });
}

export interface SayVoiceSettings {
  provider?: TtsProviderId;
  baseUrl: string;
  model: string;
  voice: string;
  region?: string;
}

export interface SaySpeechDeps {
  /** The server voice as saved in Settings → Voice. */
  settings(): SayVoiceSettings;
  /** Whether that voice has what it needs to be called. */
  configured(): boolean;
  key(): string | undefined;
  secret(): string | undefined;
  fetchFn?: typeof fetch;
  /** Built-in voices; null while the package is disabled. */
  localTts(): LocalTts | null;
  localVoices(): readonly LocalVoiceDescriptor[];
  /** The directory of an installed built-in voice. */
  voiceDir(id: string): Promise<string | null | undefined>;
  runtimeInstalled(): boolean;
  timeoutMs?: number;
}

export type SaySpeech = { wav: Buffer } | { reason: string };

/** Primary language subtags that may read `text`, best first. */
export function spokenLanguages(text: string, lang?: string): string[] {
  const given = lang?.trim().split("-")[0]?.toLowerCase();
  if (given) return [given];
  if (/[іїєґ]/i.test(text)) return ["uk"];
  if (/[ыэъё]/i.test(text)) return ["ru"];
  if (/\p{Script=Cyrillic}/u.test(text)) return ["uk", "ru"];
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return ["ja"];
  const scripts: Array<[RegExp, string]> = [
    [/\p{Script=Han}/u, "zh"], [/\p{Script=Hangul}/u, "ko"], [/\p{Script=Arabic}/u, "ar"],
    [/\p{Script=Greek}/u, "el"], [/\p{Script=Devanagari}/u, "hi"], [/\p{Script=Georgian}/u, "ka"],
  ];
  return [scripts.find(([script]) => script.test(text))?.[1] ?? "en"];
}

const QUALITY_ORDER: Record<LocalVoiceQuality, number> = { natural: 0, clear: 1, basic: 2 };

/** Collects a PCM stream, stopping once there is more than a clip can hold. */
async function collect(body: ReadableStream<Uint8Array>, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length <= maxBytes) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value) {
        chunks.push(value);
        length += value.byteLength;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
  return Buffer.concat(chunks);
}

/** Never throws and never takes longer than the timeout: a reminder without a
 *  voice is still a reminder. */
export async function synthesizeSayClip(deps: SaySpeechDeps, text: string, lang?: string): Promise<SaySpeech> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<SaySpeech>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ reason: "speech synthesis timed out" });
    }, deps.timeoutMs ?? TIMEOUT_MS);
  });
  const speak = async (): Promise<SaySpeech> => {
    const settings = deps.settings();
    const provider = settings.provider ?? "openai-compatible";
    let audio: PcmAudio | undefined;
    if (streamsPcm(provider) && deps.configured()) {
      const key = deps.key();
      const secret = deps.secret();
      const stream = await synthesizeSpeechStream({
        settings: { provider, baseUrl: settings.baseUrl, model: settings.model, voice: settings.voice, region: settings.region ?? "" },
        text: text.slice(0, ttsProviderInfo(provider).maxChars),
        ...(lang ? { lang } : {}),
        ...(key ? { key } : {}),
        ...(secret ? { secret } : {}),
        fetchFn: deps.fetchFn ?? fetch,
        signal: controller.signal,
      });
      audio = {
        pcm: await collect(stream.body, (SAY_MAX_CLIP_SECONDS + 1) * stream.sampleRate * 2, controller.signal),
        sampleRate: stream.sampleRate,
      };
    } else {
      const tts = deps.localTts();
      if (!tts || !deps.runtimeInstalled()) return { reason: "no server voice that can make a clip is set up (Settings → Voice)" };
      const wanted = spokenLanguages(text, lang);
      const voices = [...deps.localVoices()].sort((a, b) => QUALITY_ORDER[a.quality] - QUALITY_ORDER[b.quality]);
      for (const language of wanted) {
        for (const voice of voices) {
          const tag = voice.languages.find((entry) => entry.split("-")[0]!.toLowerCase() === language);
          const dir = tag ? await deps.voiceDir(voice.id) : null;
          if (!tag || !dir) continue;
          // The wait may have used the whole budget: do not start a synthesis nobody takes.
          controller.signal.throwIfAborted();
          const speech = await tts.synthesize(voice, dir, { text, lang: tag });
          audio = pcmFromWav(speech.wav);
          if (!audio) return { reason: "the built-in voice returned unreadable audio" };
          const wav = finishClip(audio);
          return wav ? { wav } : { reason: "the voice returned no audible audio" };
        }
      }
      return { reason: `no installed server voice reads this language (${wanted.join("/")})` };
    }
    const wav = finishClip(audio);
    return wav ? { wav } : { reason: "the voice returned no audible audio" };
  };
  try {
    return await Promise.race([
      speak().catch((error: unknown): SaySpeech => {
        // The service's own words stay out of the model's context.
        const status = (error as { status?: unknown }).status;
        return { reason: `speech synthesis failed${typeof status === "number" ? ` (HTTP ${status})` : ""}` };
      }),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
