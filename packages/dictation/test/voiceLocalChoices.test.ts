// The local choices on Engines and the built-in voice picker: each local
// engine lists only its own models, the natural voice is suggested where it
// keeps up, a voice that repeats its speakers per language lists each once,
// and every language the built-in voices read has a preview sentence.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://polyth.test/" });
Object.assign(globalThis, { window: dom, document: dom.document, localStorage: dom.localStorage });

const { localModelsFor, localModelChoice } = await import("../widgets/VoiceEngines.tsx");
const { previewSample, rankLocalVoices, speakerMenu } = await import("../widgets/LocalVoicePicker.tsx");
const { localModelCatalog, DEFAULT_LOCAL_MODEL_ID } = await import("../src/browser.ts");
const { localVoiceCatalog } = await import("../src/localVoiceCatalog.ts");

const models = localModelCatalog().map((model) => ({ ...model, state: "missing" as const, downloadedBytes: 0, totalBytes: model.archiveBytes }));

test("each local engine lists only its own models, and switching keeps a model it runs", () => {
  const parakeet = localModelsFor(models, "local-parakeet");
  const nemotron = localModelsFor(models, "local-nemotron");
  assert.ok(parakeet.length > 0 && parakeet.every((model) => model.provider === "local-parakeet"));
  assert.ok(nemotron.length > 0 && nemotron.every((model) => model.provider === "local-nemotron"));
  assert.equal(parakeet.length + nemotron.length, models.length);
  // A server that predates the field lists Nemotron models only.
  assert.deepEqual(localModelsFor<{ id: string; provider?: string }>([{ id: "old" }], "local-nemotron"), [{ id: "old" }]);
  assert.deepEqual(localModelsFor<{ id: string; provider?: string }>([{ id: "old" }], "local-parakeet"), []);

  assert.equal(localModelChoice(models, "local-parakeet", DEFAULT_LOCAL_MODEL_ID), parakeet[0]!.id,
    "a Nemotron model is not kept for Parakeet");
  assert.equal(localModelChoice(models, "local-nemotron", parakeet[0]!.id), DEFAULT_LOCAL_MODEL_ID);
  assert.equal(localModelChoice(models, "local-nemotron", nemotron.at(-1)!.id), nemotron.at(-1)!.id);
});

const voices = localVoiceCatalog().map((voice) => ({ ...voice, state: "missing" as const, downloadedBytes: 0, totalBytes: voice.archiveBytes }));

test("the natural voice that keeps up is suggested first", () => {
  assert.equal(rankLocalVoices(voices, "uk")[0]!.label, "Supertonic 3", "not the basic Ukrainian voice");
  const english = rankLocalVoices(voices, "en-US");
  assert.equal(english[0]!.label, "Supertonic 3");
  assert.equal(english.at(-1)!.label, "Kokoro", "an unmeasured Kokoro goes last");
  const measured = voices.map((voice) => voice.label === "Kokoro" ? { ...voice, realtimeFactor: 0.4 } : voice);
  assert.notEqual(rankLocalVoices(measured, "en-US").at(-1)!.label, "Kokoro", "a Kokoro measured fast enough is a natural voice like the others");
  const slow = voices.map((voice) => voice.label === "Supertonic 3" ? { ...voice, realtimeFactor: 2.5 } : voice);
  assert.notEqual(rankLocalVoices(slow, "uk")[0]!.label, "Supertonic 3", "a voice measured slower than it speaks is not suggested");
});

test("speakers repeated per language are listed once, with unique ids", () => {
  const supertonic = voices.find((voice) => voice.label === "Supertonic 3")!;
  const ukrainian = speakerMenu(supertonic.speakers, "uk");
  assert.equal(ukrainian.length, 10);
  assert.equal(new Set(ukrainian.map((speaker) => speaker.id)).size, 10);
  assert.ok(ukrainian.every((speaker) => !speaker.label.includes("·")), "one language: the name alone");
  const unspoken = speakerMenu(supertonic.speakers, "xx");
  assert.equal(new Set(unspoken.map((speaker) => speaker.id)).size, unspoken.length, "no duplicate keys in the fallback menu");
  assert.equal(unspoken.length, 10);
});

test("every language a built-in voice reads has its own preview sentence", () => {
  const english = previewSample("en");
  const langs = new Set(voices.flatMap((voice) => voice.speakers?.length ? voice.speakers.map((speaker) => speaker.lang) : voice.languages)
    .map((lang) => lang.toLowerCase().split("-")[0]!));
  const missing = [...langs].filter((lang) => lang !== "en" && previewSample(lang) === english);
  assert.deepEqual(missing, []);
});
