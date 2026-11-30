import test from "node:test";
import assert from "node:assert/strict";
import { SAY_MAX_CLIP_SECONDS, finishClip, pcmFromWav, spokenLanguages, synthesizeSayClip, wavFromPcm, type SaySpeechDeps } from "../src/saySpeech.ts";
import { localVoiceCatalog } from "../src/localVoiceCatalog.ts";
import type { LocalTts } from "../src/localTts.ts";

/** A square wave of `seconds` at `amplitude`. */
const tone = (seconds: number, sampleRate: number, amplitude = 1_000): Buffer => {
  const pcm = Buffer.alloc(Math.round(seconds * sampleRate) * 2);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(i % 2 ? -amplitude : amplitude, i * 2);
  return pcm;
};
const peakOf = (pcm: Buffer): number => {
  let peak = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  return peak;
};
const TARGET_PEAK = Math.round(0.89 * 32767);

test("PCM wraps into a 16-bit mono WAV and reads back", () => {
  const pcm = tone(0.1, 16_000);
  const wav = wavFromPcm({ pcm, sampleRate: 16_000 });
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt32LE(28), 32_000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.deepEqual(pcmFromWav(wav), { pcm, sampleRate: 16_000 });
  // A half sample at the end of a stream is dropped.
  assert.equal(wavFromPcm({ pcm: Buffer.alloc(5), sampleRate: 8_000 }).length, 48);
  assert.equal(pcmFromWav(Buffer.from("not a wav file at all")), undefined);
});

test("a short clip keeps its length and is levelled to the target peak", () => {
  const clip = pcmFromWav(finishClip({ pcm: tone(2, 24_000), sampleRate: 24_000 })!)!;
  assert.equal(clip.pcm.length, 2 * 24_000 * 2);
  assert.equal(peakOf(clip.pcm), TARGET_PEAK);
  assert.equal(peakOf(pcmFromWav(finishClip({ pcm: tone(1, 24_000, 32_767), sampleRate: 24_000 })!)!.pcm), TARGET_PEAK);
  // Not cut, so the last sample is not faded.
  assert.equal(Math.abs(clip.pcm.readInt16LE(clip.pcm.length - 2)), TARGET_PEAK);
});

test("a long clip is cut at 29 s with a 50 ms fade", () => {
  const rate = 24_000;
  const clip = pcmFromWav(finishClip({ pcm: tone(40, rate), sampleRate: rate })!)!;
  const samples = clip.pcm.length / 2;
  assert.equal(samples, SAY_MAX_CLIP_SECONDS * rate);
  const at = (index: number) => Math.abs(clip.pcm.readInt16LE(index * 2));
  assert.equal(at(samples - 1), 0);
  assert.equal(at(samples - 1 - 0.05 * rate), TARGET_PEAK);
  assert.ok(Math.abs(at(samples - 1 - 0.025 * rate) - TARGET_PEAK / 2) < 100);
});

test("a long high-rate clip is halved to stay within the host's 2 MiB", () => {
  // A steady level: the alternating tone would average to silence when halved.
  const steady = Buffer.alloc(29 * 44_100 * 2);
  for (let i = 0; i < steady.length / 2; i++) steady.writeInt16LE(500, i * 2);
  const halved = finishClip({ pcm: steady, sampleRate: 44_100 })!;
  assert.ok(halved.length <= 2 * 1024 * 1024);
  assert.equal(pcmFromWav(halved)!.sampleRate, 22_050);
});

test("silence is not a clip", () => {
  assert.equal(finishClip({ pcm: Buffer.alloc(4_800), sampleRate: 24_000 }), undefined);
});

test("the language of a sentence follows its tag, else its script", () => {
  assert.deepEqual(spokenLanguages("Hello", "de-DE"), ["de"]);
  assert.deepEqual(spokenLanguages("Сьогодні буде прекрасний день."), ["uk"]);
  assert.deepEqual(spokenLanguages("Это будет хороший день"), ["ru"]);
  assert.deepEqual(spokenLanguages("Пора спати"), ["uk", "ru"]);
  assert.deepEqual(spokenLanguages("Time to go"), ["en"]);
});

const base = (patch: Partial<SaySpeechDeps> = {}): SaySpeechDeps => ({
  settings: () => ({ provider: "openai", baseUrl: "", model: "tts-1", voice: "alloy" }),
  configured: () => true,
  key: () => "test-key",
  secret: () => undefined,
  localTts: () => null,
  localVoices: localVoiceCatalog,
  voiceDir: async () => null,
  runtimeInstalled: () => false,
  ...patch,
});

test("a streaming server voice becomes a WAV at its rate", async () => {
  const pcm = tone(0.5, 24_000);
  const fetchFn = (async () => new Response(new Uint8Array(pcm))) as unknown as typeof fetch;
  const speech = await synthesizeSayClip(base({ fetchFn }), "Hello");
  assert.ok("wav" in speech);
  const audio = pcmFromWav(speech.wav)!;
  assert.equal(audio.sampleRate, 24_000);
  assert.equal(audio.pcm.length, pcm.length);
});

test("an installed built-in voice reads the sentence when no server voice streams", async () => {
  const asked: string[] = [];
  const localTts: LocalTts = {
    synthesize: async (voice, dir, request) => {
      asked.push(`${voice.id} ${dir} ${request.lang}`);
      return { wav: wavFromPcm({ pcm: tone(1, 22_050), sampleRate: 22_050 }), seconds: 1, genMs: 1 };
    },
    dispose() {},
  };
  const ukrainian = localVoiceCatalog().find((voice) => voice.languages.every((tag) => tag.startsWith("uk")))!;
  const deps = base({
    settings: () => ({ provider: "openai-compatible", baseUrl: "http://example.invalid", model: "", voice: "" }),
    localTts: () => localTts,
    runtimeInstalled: () => true,
    voiceDir: async (id) => id === ukrainian.id ? "/voices/uk" : null,
  });
  const speech = await synthesizeSayClip(deps, "Сьогодні буде прекрасний день.");
  assert.ok("wav" in speech);
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, new RegExp(`^${ukrainian.id} /voices/uk uk`));
  // An installed voice of another language does not read it.
  const foreign = await synthesizeSayClip(deps, "Time to go");
  assert.ok("reason" in foreign);
  assert.match(foreign.reason, /no installed server voice/);
});

test("without any voice, or when one fails or hangs, the clip is only a reason", async () => {
  const none = await synthesizeSayClip(base({ configured: () => false }), "Hello");
  assert.ok("reason" in none);

  const refused = (async () => new Response("secret upstream words", { status: 401 })) as unknown as typeof fetch;
  const failed = await synthesizeSayClip(base({ fetchFn: refused }), "Hello");
  assert.ok("reason" in failed);
  assert.match(failed.reason, /synthesis failed/);
  assert.doesNotMatch(failed.reason, /secret upstream words/);

  const hanging = (async () => new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) }))) as unknown as typeof fetch;
  const late = await synthesizeSayClip(base({ fetchFn: hanging, timeoutMs: 20 }), "Hello");
  assert.deepEqual(late, { reason: "speech synthesis timed out" });
});
