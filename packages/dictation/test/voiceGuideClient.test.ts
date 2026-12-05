import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  VOICE_ENDPOINT_HOSTS,
  defaultVoicePrefs,
  parseVoiceCatalog,
  parseVoicePrefs,
  speechChoiceFor,
  textLanguage,
  type VoiceGuideView,
} from "@polyth/dictation";
import { localModelCatalog } from "../src/localModelCatalog.ts";
import { localVoiceCatalog } from "../src/localVoiceCatalog.ts";
import {
  VoiceGuideError,
  applyVoiceOffer,
  betterChoice,
  canConfigureVoice,
  loadVoiceUsage,
  pickOrBest,
  planVoice,
  readDeviceFacts,
  planVoices,
  speakOfferInUse,
  suggestedNeeds,
  withAppliedVoices,
} from "../widgets/voiceGuideClient.ts";

const view = (patch: Partial<VoiceGuideView> = {}): VoiceGuideView => ({
  catalog: parseVoiceCatalog(JSON.parse(readFileSync(new URL("../catalog/voice-catalog.json", import.meta.url), "utf8")), {
    hosts: VOICE_ENDPOINT_HOSTS,
    localModels: localModelCatalog().map((model) => model.id),
    localVoices: localVoiceCatalog().map((voice) => voice.id),
  }).catalog,
  source: "bundled",
  checkedAt: null,
  environment: { runtime: "ready", memoryMb: 16_000, keyed: [], installedModels: [], installedVoices: [] },
  selection: { listen: "listen.nemotron", listenLabel: "Nemotron Streaming", listenReady: true, listenLive: true, speakServer: "speak.google-chirp" },
  downloads: [],
  ...patch,
});

const recognizer = (answer: string | Error) => {
  const ctor = function SpeechRecognition() {} as unknown as { available(options: unknown): Promise<string> };
  ctor.available = async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return ctor;
};

test("device facts: the recognizer is on the device only when the browser says so for that language", async () => {
  const voices = { getVoices: () => [
    { name: "Lesya", lang: "uk-UA" },
    { name: "Samantha", lang: "en-US" },
    { name: "Daniel (Enhanced)", lang: "en-GB" },
    // Fetched from the vendor: the text would leave the device, so it is not the device's voice.
    { name: "Google polski", lang: "pl-PL", localService: false },
  ] };
  const heard = { deviceVoices: ["uk", "en"], deviceVoiceGrades: { uk: 1, en: 2 } };
  assert.deepEqual(await readDeviceFacts({ speechSynthesis: voices }, "uk-UA"), { deviceListening: "none", ...heard });
  assert.deepEqual(await readDeviceFacts({ SpeechRecognition: recognizer("available"), speechSynthesis: voices }, "uk-UA"),
    { deviceListening: "device", ...heard });
  // A pack that could be downloaded is not on the device yet: the audio would still leave it.
  for (const answer of ["downloadable", "unavailable", new Error("refused")]) {
    assert.equal((await readDeviceFacts({ SpeechRecognition: recognizer(answer) }, "uk-UA")).deviceListening, "cloud");
  }
  assert.deepEqual(await readDeviceFacts(undefined, "en-US"), { deviceListening: "none", deviceVoices: [], deviceVoiceGrades: {} });
});

test("device voices that arrive late are waited for briefly", async () => {
  let listed: { name: string; lang: string }[] = [];
  const late = {
    getVoices: () => listed,
    addEventListener(_type: string, listener: () => void) {
      setTimeout(() => {
        listed = [{ name: "Zosia", lang: "pl-PL" }];
        listener();
      }, 5);
    },
  };
  assert.deepEqual((await readDeviceFacts({ speechSynthesis: late }, "pl-PL", { waitMs: 200 })).deviceVoices, ["pl"]);
  const never = { getVoices: () => [], addEventListener() {} };
  assert.deepEqual((await readDeviceFacts({ speechSynthesis: never }, "pl-PL", { waitMs: 10 })).deviceVoices, []);
});

test("needs start from the person's answers, otherwise from the interface and browser languages", () => {
  const answered = { languages: ["de"], mixed: false, privacy: "computer", priority: "speed" } as const;
  assert.equal(suggestedNeeds({ needs: answered }, ["en-US"], "uk"), answered);
  assert.deepEqual(suggestedNeeds({}, ["en-US", "uk-UA", "en"], "uk").languages, ["uk", "en"]);
  assert.deepEqual(suggestedNeeds({}, []).languages, ["en"]);
});

test("the speaking choice in use follows the person's own preference", () => {
  assert.equal(speakOfferInUse(view(), { ttsEngine: "browser" }), "speak.browser");
  assert.equal(speakOfferInUse(view(), { ttsEngine: "server" }), "speak.google-chirp");
  assert.equal(speakOfferInUse(view(), { ttsEngine: "local", localVoice: "kokoro-int8-multi-lang-v1_0" }), "speak.kokoro");
  assert.equal(speakOfferInUse(view(), { ttsEngine: "local", localVoice: "piper-pl_PL-gosia-medium" }), "speak.piper");
  assert.equal(speakOfferInUse(view(), { ttsEngine: "local", localVoice: "a-voice-added-by-hand" }), null);
  assert.equal(speakOfferInUse(view(), { ttsEngine: "local" }), null);
});

test("a plan uses the server's facts and the device's together", () => {
  const needs = { languages: ["en"], mixed: false, privacy: "computer", priority: "balanced" } as const;
  const plan = planVoice(view(), needs, { deviceListening: "cloud", deviceVoices: [] });
  assert.deepEqual(plan.listen.slice(0, 3).map((pick) => pick.offer.id), ["listen.parakeet-v2", "listen.canary-flash", "listen.parakeet"]);
  assert.ok(plan.listen.every((pick) => pick.offer.placement === "computer"));
  assert.deepEqual(plan.listen[0]?.steps, [{ kind: "download", bytes: 482440461 }]);
  assert.ok(!plan.speak.some((pick) => pick.offer.id === "speak.browser"));
  assert.equal(pickOrBest(plan.listen, "listen.groq-whisper")?.offer.id, "listen.parakeet-v2");
  assert.equal(pickOrBest(plan.speak, "speak.piper")?.offer.id, "speak.piper");
  assert.equal(pickOrBest([], "speak.piper"), undefined);
});

test("a better choice is mentioned only after a newer list than the one chosen from", () => {
  const needs = { languages: ["en"], mixed: false, privacy: "best", priority: "balanced" } as const;
  const current = view();
  const plan = planVoice(current, needs, { deviceListening: "cloud", deviceVoices: ["en"] });
  const mine = { ttsEngine: "browser" as const };
  assert.deepEqual(betterChoice(current, plan, mine), {});
  assert.deepEqual(betterChoice(current, plan, { ...mine, guideRevision: current.catalog.revision }), {});
  const hint = betterChoice(current, plan, { ...mine, guideRevision: current.catalog.revision - 1 });
  assert.equal(hint.listen?.offer.id, plan.listen[0]?.offer.id);
  assert.equal(hint.speak?.offer.id, plan.speak[0]?.offer.id);
  const same = { ...current, selection: { ...current.selection, listen: plan.listen[0]!.offer.id, speakServer: null } };
  assert.equal(betterChoice(same, plan, { ...mine, guideRevision: 0 }).listen, undefined);
});

test("taking a choice sends the key once, and a refusal carries the server's code", async () => {
  const sent: { path: string; body: unknown }[] = [];
  const ok = (async (path: string, init?: RequestInit) => {
    sent.push({ path, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ ...view(), prefs: { voiceByLanguage: { uk: { engine: "local", lang: "uk-UA" } } } }));
  }) as typeof fetch;
  const applied = await applyVoiceOffer({ offer: "speak.piper", languages: ["uk"] }, ok);
  await applyVoiceOffer({ offer: "listen.groq-whisper", languages: ["uk", "en"], key: "k" }, ok);
  assert.deepEqual(applied.prefs, { voiceByLanguage: { uk: { engine: "local", lang: "uk-UA" } } });
  assert.deepEqual(sent, [
    { path: "/api/voice/guide/apply", body: { offer: "speak.piper", languages: ["uk"] } },
    { path: "/api/voice/guide/apply", body: { offer: "listen.groq-whisper", languages: ["uk", "en"], key: "k" } },
  ]);
  const refused = (async () => new Response(JSON.stringify({ error: "unavailable", message: "This computer cannot run local speech models." }), { status: 503 })) as typeof fetch;
  await assert.rejects(applyVoiceOffer({ offer: "listen.nemotron", languages: [] }, refused), (error: unknown) =>
    error instanceof VoiceGuideError && error.status === 503 && error.code === "unavailable");
});

test("a region travels with the choice that needs one, and usage is asked for by vendor", async () => {
  const sent: { path: string; body?: unknown }[] = [];
  const fetchFn = (async (path: string, init?: RequestInit) => {
    sent.push({ path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return new Response(JSON.stringify(init ? { ...view(), prefs: {} } : { vendor: "soniox", state: "no-key" }));
  }) as typeof fetch;
  await applyVoiceOffer({ offer: "listen.azure", languages: ["uk"], region: "westeurope" }, fetchFn);
  await applyVoiceOffer({ offer: "listen.azure", languages: ["uk"], region: "" }, fetchFn);
  assert.deepEqual(await loadVoiceUsage("soniox", fetchFn), { vendor: "soniox", state: "no-key" });
  await loadVoiceUsage("a&b=c", fetchFn);
  assert.deepEqual(sent, [
    { path: "/api/voice/guide/apply", body: { offer: "listen.azure", languages: ["uk"], region: "westeurope" } },
    { path: "/api/voice/guide/apply", body: { offer: "listen.azure", languages: ["uk"] } },
    { path: "/api/voice/guide/usage?vendor=soniox" },
    { path: "/api/voice/guide/usage?vendor=a%26b%3Dc" },
  ]);
});

test("a device that cannot read the server's voice settings cannot change them", async () => {
  assert.equal(await canConfigureVoice((async () => new Response("{}")) as typeof fetch), true);
  assert.equal(await canConfigureVoice((async () => new Response("{}", { status: 403 })) as typeof fetch), false);
  assert.equal(await canConfigureVoice((async () => { throw new Error("offline"); }) as typeof fetch), false);
});

test("the language of a reply is told by its script, and inside a script by a language's own letters", () => {
  assert.equal(textLanguage("Готово, зміни збережено у файлі.", ["en", "uk"]), "uk");
  assert.equal(textLanguage("Done, the changes are saved.", ["uk", "en"]), "en");
  assert.equal(textLanguage("Запустив `npm test`: 12 passed, 0 failed", ["uk", "en"]), "en");
  assert.equal(textLanguage("Это ответ, который объясняет решение.", ["uk", "ru"]), "ru");
  assert.equal(textLanguage("Це відповідь, яка пояснює рішення.", ["ru", "uk"]), "uk");
  assert.equal(textLanguage("テストは成功しました", ["zh", "ja"]), "ja");
  assert.equal(textLanguage("测试已经通过", ["ja", "zh"]), "zh");
  // English and German share their letters: the earlier language stands.
  assert.equal(textLanguage("Das ist fertig.", ["en", "de"]), "en");
  assert.equal(textLanguage("Done.", ["uk"]), undefined);
  assert.equal(textLanguage("42 ✓", ["uk", "en"]), undefined);
  assert.equal(textLanguage("anything", []), undefined);
});

test("a reply is read by the voice for its language; one voice reads everything when no more are set", () => {
  const prefs = parseVoicePrefs(JSON.stringify({
    ttsEngine: "local", lang: "uk-UA", localVoice: "piper-uk_UA-lada-x_low",
    voiceByLanguage: {
      "uk-UA": { engine: "local", lang: "uk-UA", localVoice: "piper-uk_UA-lada-x_low" },
      en: { engine: "local", lang: "en-US", localVoice: "kokoro-int8-multi-lang-v1_0", localSpeaker: 2 },
      xx1: { engine: "local", lang: "en-US" },
      de: { engine: "radio", lang: "de-DE" },
      fr: { engine: "browser" },
    },
  }));
  assert.deepEqual(Object.keys(prefs.voiceByLanguage ?? {}), ["uk", "en"]);
  assert.deepEqual(speechChoiceFor(prefs, "The build is green."), { engine: "local", lang: "en-US", localVoice: "kokoro-int8-multi-lang-v1_0", localSpeaker: 2 });
  assert.deepEqual(speechChoiceFor(prefs, "Збірка зелена."), { engine: "local", lang: "uk-UA", localVoice: "piper-uk_UA-lada-x_low" });
  // Nothing to tell the language by, or no text at all: the person's one voice.
  assert.deepEqual(speechChoiceFor(prefs, "42"), { engine: "local", lang: "uk-UA", localVoice: "piper-uk_UA-lada-x_low" });
  assert.deepEqual(speechChoiceFor(prefs), { engine: "local", lang: "uk-UA", localVoice: "piper-uk_UA-lada-x_low" });
  assert.deepEqual(speechChoiceFor(defaultVoicePrefs(), "Hello there"), { engine: "browser", lang: "en-US" });
  assert.equal(parseVoicePrefs("{}").voiceByLanguage, undefined);
});

test("each language gets a voice: one for all where it reads them, a second where it would read badly", () => {
  const device = { deviceListening: "cloud", deviceVoices: [] } as const;
  const local = { mixed: false, privacy: "computer", priority: "balanced" } as const;
  const both = planVoices(view(), { ...local, languages: ["uk", "en"] }, device);
  // One natural voice reads both; a second voice of the same grade is not worth a second persona.
  assert.deepEqual(both.map((entry) => `${entry.language}:${entry.pick.offer.id}`), ["uk:speak.supertonic", "en:speak.supertonic"]);
  // English alone keeps the voice that is strongest in English.
  assert.deepEqual(planVoices(view(), { ...local, languages: ["en"] }, device).map((entry) => entry.pick.offer.id), ["speak.kokoro"]);
  // A basic voice for the main language does not hold on to a language a better grade reads.
  const arabic = planVoices(view(), { ...local, languages: ["zh", "en"] }, device);
  assert.deepEqual(arabic.map((entry) => `${entry.language}:${entry.pick.offer.id}`), ["zh:speak.kokoro", "en:speak.kokoro"]);
  const withoutNatural = { ...view(), catalog: { ...view().catalog, offers: view().catalog.offers.filter((offer) => offer.id !== "speak.supertonic") } };
  assert.deepEqual(planVoices(withoutNatural, { ...local, languages: ["uk", "en"] }, device).map((entry) => `${entry.language}:${entry.pick.offer.id}`),
    ["uk:speak.piper", "en:speak.kokoro"]);
  const latin = planVoices(view(), { ...local, languages: ["en", "es"] }, device);
  assert.deepEqual(latin.map((entry) => `${entry.language}:${entry.pick.offer.id}`), ["en:speak.kokoro", "es:speak.kokoro"]);
  // A service for the main language is the only service: a second language does not add another.
  const cloud = planVoices(view(), { languages: ["uk", "en"], mixed: false, privacy: "best", priority: "balanced" }, device);
  const services = new Set(cloud.filter((entry) => entry.pick.offer.placement === "cloud").map((entry) => entry.pick.offer.id));
  assert.ok(services.size <= 1);
  assert.equal(cloud.length, 2);
});

test("applied voices merge per language and mirror the main language for older clients", () => {
  const prefs = { ...defaultVoicePrefs(), localVoice: "kokoro-int8-multi-lang-v1_0", localSpeaker: 4, ttsEngine: "local" as const };
  const next = withAppliedVoices(prefs, { voiceByLanguage: { uk: { engine: "local", lang: "uk-UA", localVoice: "piper-uk_UA-lada-x_low" } } }, "uk");
  assert.deepEqual(next, {
    voiceByLanguage: { uk: { engine: "local", lang: "uk-UA", localVoice: "piper-uk_UA-lada-x_low" } },
    ttsEngine: "local", lang: "uk-UA", localVoice: "piper-uk_UA-lada-x_low",
  });
  const second = withAppliedVoices({ ...prefs, ...next }, { voiceByLanguage: { en: { engine: "local", lang: "en-US", localVoice: "kokoro-int8-multi-lang-v1_0" } } }, "uk");
  assert.deepEqual(Object.keys(second.voiceByLanguage ?? {}), ["uk", "en"]);
  assert.equal(second.localVoice, "piper-uk_UA-lada-x_low");
  // The main language was not part of this change: the single-voice fields stay.
  const other = withAppliedVoices(prefs, { voiceByLanguage: { en: { engine: "browser", lang: "en-US" } } }, "uk");
  assert.equal(other.ttsEngine, "local");
  assert.equal(other.localVoice, "kokoro-int8-multi-lang-v1_0");
  assert.equal(other.localSpeaker, 4);
  assert.equal(speakOfferInUse(view(), { ...prefs, ...other }, "en"), "speak.browser");
  assert.equal(speakOfferInUse(view(), { ...prefs, ...other }, "uk"), "speak.kokoro");
});
