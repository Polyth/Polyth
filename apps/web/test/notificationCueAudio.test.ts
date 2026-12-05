import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILTIN_SOUND_IDS,
  builtinIntro,
  builtinSoundOf,
  bytesToBase64,
  composeCueSamples,
  CUE_MAX_SECONDS,
  CUE_SAMPLE_RATE,
  encodeWav,
  synthesizeBuiltinSound,
  trimSilence,
} from "../src/notificationCueAudio.ts";

test("encodeWav writes a canonical 16-bit mono PCM RIFF the server accepts", () => {
  const wav = encodeWav(new Float32Array([0, 1, -1, 0.5, 2]), 24_000);
  const view = new DataView(wav.buffer);
  const ascii = (offset: number) => String.fromCharCode(...wav.subarray(offset, offset + 4));
  assert.equal(wav.length, 44 + 10);
  assert.equal(ascii(0), "RIFF");
  assert.equal(view.getUint32(4, true), wav.length - 8);
  assert.equal(ascii(8), "WAVE");
  assert.equal(ascii(12), "fmt ");
  assert.equal(view.getUint16(20, true), 1, "PCM");
  assert.equal(view.getUint16(22, true), 1, "mono");
  assert.equal(view.getUint32(24, true), 24_000);
  assert.equal(view.getUint32(28, true), 48_000, "byte rate");
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(ascii(36), "data");
  assert.equal(view.getUint32(40, true), 10);
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => view.getInt16(44 + i * 2, true)), [0, 32767, -32768, 16384, 32767], "clamped");
});

test("trimSilence drops quiet ends but keeps a short pad", () => {
  const rate = CUE_SAMPLE_RATE;
  const samples = new Float32Array(rate); // one second
  samples.fill(0.3, rate / 2, rate / 2 + 100);
  const trimmed = trimSilence(samples, rate);
  const pad = Math.round(0.06 * rate);
  assert.equal(trimmed.length, 100 + 2 * pad);
  assert.equal(trimmed[pad], samples[rate / 2]);
  assert.equal(trimSilence(new Float32Array(500), rate).length, 0, "all silence");
});

test("composeCueSamples puts the intro, a pause, then the phrase, both levelled", () => {
  const rate = CUE_SAMPLE_RATE;
  const intro = new Float32Array(rate / 2).fill(0.2);
  const phrase = new Float32Array(rate).fill(-0.05);
  const out = composeCueSamples({ intro, phrase }, rate);
  const pad = Math.round(0.06 * rate);
  const gap = Math.round(0.15 * rate);
  // A constant clip has no silent ends, so trimming keeps it whole.
  assert.equal(out.length, intro.length + gap + phrase.length);
  assert.ok(Math.abs(out[0]! - 0.8) < 1e-6, "intro gain is capped at 4x");
  assert.equal(out[intro.length + 1], 0, "pause");
  assert.ok(Math.abs(out[intro.length + gap]! + 0.2) < 1e-6, "phrase raised to the same cap");
  assert.equal(composeCueSamples({ phrase }, rate).length, phrase.length, "phrase alone has no pause");
  assert.equal(composeCueSamples({}, rate).length, 0);
  assert.ok(pad > 0);
});

test("composeCueSamples cuts a result longer than 29 s with a fade", () => {
  const rate = 8_000;
  const out = composeCueSamples({ intro: new Float32Array(20 * rate).fill(0.5), phrase: new Float32Array(20 * rate).fill(0.5) }, rate);
  assert.equal(out.length, CUE_MAX_SECONDS * rate);
  assert.equal(out[out.length - 1], 0, "faded to silence");
});

test("every synthesized built-in sound is short, audible and within range", () => {
  for (const id of BUILTIN_SOUND_IDS) {
    if (id === "polyth") continue; // the app's own decoded ding
    const samples = synthesizeBuiltinSound(id);
    let peak = 0;
    for (const value of samples) peak = Math.max(peak, Math.abs(value));
    assert.ok(samples.length > 0.1 * CUE_SAMPLE_RATE && samples.length < 2.5 * CUE_SAMPLE_RATE, `${id} length`);
    assert.ok(peak > 0.1 && Number.isFinite(peak), `${id} audible`);
    assert.equal(builtinSoundOf(builtinIntro(id)), id);
  }
  assert.equal(builtinSoundOf("builtin:nope"), undefined);
  assert.equal(builtinSoundOf("polyth-cue-0123456789abcdef0123.wav"), undefined);
});

test("bytesToBase64 handles clips larger than one chunk", () => {
  const bytes = new Uint8Array(0x8000 * 2 + 7).map((_, i) => i % 251);
  assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString("base64"));
});
