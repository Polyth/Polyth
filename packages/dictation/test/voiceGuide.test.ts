import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  VOICE_ENDPOINT_HOSTS,
  VoiceCatalogError,
  conversationFeel,
  languageFit,
  matchListenOffer,
  parseVoiceCatalog,
  parseVoiceNeeds,
  parseVoicePrefs,
  recommendVoice,
  type VoiceCatalog,
  type VoiceEnvironment,
  type VoiceNeeds,
} from "@polyth/dictation";
import { localModelCatalog } from "../src/localModelCatalog.ts";
import { localVoiceCatalog } from "../src/localVoiceCatalog.ts";

const LIMITS = {
  hosts: VOICE_ENDPOINT_HOSTS,
  localModels: localModelCatalog().map((model) => model.id),
  localVoices: localVoiceCatalog().map((voice) => voice.id),
};
const shipped = (): unknown => JSON.parse(readFileSync(new URL("../catalog/voice-catalog.json", import.meta.url), "utf8"));
const catalog = (): VoiceCatalog => parseVoiceCatalog(shipped(), LIMITS).catalog;

const env = (patch: Partial<VoiceEnvironment> = {}): VoiceEnvironment => ({
  runtime: "available",
  memoryMb: 16_000,
  keyed: [],
  installedModels: [],
  installedVoices: [],
  deviceListening: "cloud",
  deviceVoices: ["en", "uk"],
  ...patch,
});
const needs = (patch: Partial<VoiceNeeds> = {}): VoiceNeeds => ({
  languages: ["en"], mixed: false, privacy: "free", priority: "balanced", ...patch,
});
const top = (role: "listen" | "speak", n: VoiceNeeds, e: VoiceEnvironment = env()): string | undefined =>
  recommendVoice(catalog(), n, e)[role][0]?.offer.id;

test("every shipped offer is one this build can run, and each is dated and sourced", () => {
  const parsed = parseVoiceCatalog(shipped(), LIMITS);
  assert.deepEqual(parsed.skipped, []);
  assert.ok(parsed.catalog.revision >= 1);
  assert.ok(parsed.catalog.offers.some((offer) => offer.role === "listen"));
  assert.ok(parsed.catalog.offers.some((offer) => offer.role === "speak"));
  for (const offer of parsed.catalog.offers) {
    assert.match(offer.checked, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(offer.sources.length > 0, `${offer.id} names where its facts come from`);
    // Nothing is free forever by assumption: a service either says so or has a key step.
    if (offer.placement === "cloud") assert.ok(offer.needs.key, `${offer.id} is a service and takes a key`);
    else assert.equal(offer.needs.key, undefined, `${offer.id} runs here and takes no key`);
  }
});

test("a list cannot reach past the code: unknown hosts, providers, models and voices are skipped", () => {
  const base = (shipped() as { offers: Record<string, unknown>[] }).offers;
  const groq = base.find((offer) => offer.id === "listen.groq-whisper")!;
  const nemotron = base.find((offer) => offer.id === "listen.nemotron")!;
  const piper = base.find((offer) => offer.id === "speak.piper")!;
  const bad = (id: string, offer: Record<string, unknown>) => ({ ...offer, id });
  const { catalog: parsed, skipped } = parseVoiceCatalog({
    schema: 1, revision: 9, updated: "2026-12-01",
    offers: [
      groq,
      bad("evil.host", { ...groq, apply: { ...(groq.apply as object), baseUrl: "https://api.groq.com.evil.example/openai/v1" } }),
      bad("plain.http", { ...groq, apply: { ...(groq.apply as object), baseUrl: "http://api.groq.com/openai/v1" } }),
      bad("with.login", { ...groq, apply: { ...(groq.apply as object), baseUrl: "https://user:pass@api.groq.com/openai/v1" } }),
      // A key typed for a service must not be sent to a server on this computer.
      bad("keyed.loopback", { ...groq, apply: { ...(groq.apply as object), baseUrl: "http://localhost:8000/v1" } }),
      bad("no.provider", { ...groq, apply: { kind: "listen", provider: "made-up" } }),
      bad("public.parakeet", { ...nemotron, apply: { kind: "listen", provider: "local-parakeet" } }),
      bad("unknown.model", { ...nemotron, apply: { kind: "listen", provider: "local-nemotron", localModel: "not-in-this-build" } }),
      bad("unknown.voice", { ...piper, apply: { kind: "speak", engine: "local", localVoices: { en: "not-in-this-build" } } }),
      bad("wrong.place", { ...groq, placement: "computer" }),
      bad("bad.slot", { ...groq, needs: { key: { slot: "tts-secret:polly", url: "https://console.groq.com/keys" } } }),
      // A well-formed slot of another service: the key typed for Groq would be filed as ElevenLabs's.
      bad("other.slot", { ...groq, needs: { key: { slot: "dictation:elevenlabs", url: "https://console.groq.com/keys" } } }),
      bad("bad.link", { ...groq, needs: { key: { slot: "dictation:openai-compatible", url: "javascript:alert(1)" } } }),
      groq,
    ],
  }, LIMITS);
  assert.deepEqual(parsed.offers.map((offer) => offer.id), ["listen.groq-whisper", "public.parakeet"]);
  assert.deepEqual(skipped.map((entry) => entry.id), [
    "evil.host", "plain.http", "with.login", "keyed.loopback", "no.provider",
    "unknown.model", "unknown.voice", "wrong.place", "bad.slot", "other.slot", "bad.link", "listen.groq-whisper",
  ]);
  assert.equal(parsed.revision, 9);
});

test("a document as a whole is refused when it is not a catalog this build reads", () => {
  for (const document of [null, [], {}, { schema: 2, revision: 1, updated: "2026-12-01", offers: [] },
    { schema: 1, revision: 0, updated: "2026-12-01", offers: [] }, { schema: 1, revision: 1, updated: "soon", offers: [] },
    { schema: 1, revision: 1, updated: "2026-12-01", offers: "none" }]) {
    assert.throws(() => parseVoiceCatalog(document, LIMITS), VoiceCatalogError);
  }
});

test("language fit: named, strong, weak, excluded and broad models", () => {
  const offers = catalog().offers;
  const piper = offers.find((offer) => offer.id === "speak.piper")!;
  const nemotron = offers.find((offer) => offer.id === "listen.nemotron")!;
  const groq = offers.find((offer) => offer.id === "listen.groq-whisper")!;
  assert.equal(languageFit(piper, "uk-UA"), 1);
  assert.equal(languageFit(piper, "de"), 2);
  assert.equal(languageFit(piper, "ja"), 0);
  assert.equal(languageFit(nemotron, "en-US"), 3);
  assert.equal(languageFit(nemotron, "uk"), 2);
  assert.equal(languageFit(groq, "sw"), 2);
  assert.equal(languageFit(groq, "not a tag"), 0);
});

test("only this computer: nothing leaves, whatever else would score higher", () => {
  const plan = recommendVoice(catalog(), needs({ languages: ["uk", "en"], privacy: "computer" }), env());
  // The model that is strong in Ukrainian leads; the slow but accurate Whisper
  // follows, and a model that hears only Ukrainian comes last for two languages.
  assert.deepEqual(plan.listen.map((pick) => pick.offer.id), [
    "listen.parakeet", "listen.whisper-turbo", "listen.nemotron", "listen.whisper-small",
    "listen.omnilingual", "listen.whisper-tiny", "listen.whisper-base", "listen.moonshine-uk",
  ]);
  // Each language gets the model made for it.
  assert.equal(top("listen", needs({ languages: ["en"], privacy: "computer", priority: "speed" })), "listen.parakeet-v2");
  assert.equal(top("listen", needs({ languages: ["zh"], privacy: "computer" })), "listen.sense-voice");
  assert.equal(top("listen", needs({ languages: ["de"], privacy: "computer" })), "listen.canary-flash");
  assert.equal(top("listen", needs({ languages: ["uk"], privacy: "computer" })), "listen.parakeet");
  for (const pick of [...plan.listen, ...plan.speak]) assert.notEqual(pick.offer.placement, "cloud");
  // The browser's recognizer sends audio to its vendor unless it runs on the device.
  assert.ok(!plan.listen.some((pick) => pick.offer.id === "listen.browser"));
  const onDevice = recommendVoice(catalog(), needs({ privacy: "computer" }), env({ deviceListening: "device" }));
  assert.ok(onDevice.listen.some((pick) => pick.offer.id === "listen.browser"));
  // Steps say what is still missing, in order: the speech engine, then the model.
  assert.deepEqual(plan.listen[0]?.steps.map((step) => step.kind), ["runtime", "download"]);
  assert.equal(plan.listen[0]?.ready, false);
});

test("a computer that cannot run local models is offered none", () => {
  const plan = recommendVoice(catalog(), needs({ privacy: "computer" }), env({ runtime: "unsupported", deviceListening: "none" }));
  assert.deepEqual(plan.listen, []);
  assert.deepEqual(plan.speak.map((pick) => pick.offer.id), ["speak.browser"]);
  // Too little memory for the larger models leaves the smaller ones; less still, none.
  const local = (memoryMb: number) => recommendVoice(catalog(), needs({ privacy: "computer" }), env({ memoryMb })).listen.map((pick) => pick.offer.id);
  assert.deepEqual(local(4_000), [
    "listen.parakeet-v2", "listen.canary-flash", "listen.nemotron", "listen.whisper-base", "listen.whisper-small",
    "listen.moonshine-en", "listen.sense-voice", "listen.whisper-tiny", "listen.omnilingual",
  ]);
  assert.deepEqual(local(2_000), [
    "listen.canary-flash", "listen.whisper-base", "listen.moonshine-en", "listen.sense-voice", "listen.whisper-tiny",
  ]);
  assert.deepEqual(local(600), []);
});

test("free: paid services are left out and a free choice leads", () => {
  const plan = recommendVoice(catalog(), needs({ languages: ["uk"], privacy: "free" }), env());
  assert.ok(!plan.listen.some((pick) => pick.offer.cost.kind === "paid"));
  // Free to start is not free: such a service stays an alternative below the free ones.
  for (const role of ["listen", "speak"] as const) {
    assert.ok(["free", "free-tier"].includes(plan[role][0]!.offer.cost.kind));
    const kinds = plan[role].map((pick) => pick.offer.cost.kind);
    assert.ok(kinds.includes("credit") && kinds.indexOf("credit") > 0);
  }
  assert.equal(top("listen", needs({ languages: ["en"], privacy: "free" })), "listen.parakeet-v2");
  assert.equal(top("listen", needs({ languages: ["uk"], privacy: "free" })), "listen.parakeet");
  // A language no local model covers goes to the free service that does.
  assert.equal(top("listen", needs({ languages: ["ja"], privacy: "free" }), env({ deviceListening: "none" })), "listen.groq-whisper");
  // A device without a voice for the language: the natural voice on this computer,
  // and where the computer cannot run one, a service with a standing allowance.
  assert.equal(top("speak", needs({ languages: ["uk"], privacy: "free" }), env({ deviceVoices: ["en"] })), "speak.supertonic");
  assert.equal(top("speak", needs({ languages: ["uk"], privacy: "free" }), env({ deviceVoices: ["en"], runtime: "unsupported" })), "speak.azure");
});

test("best quality: the strongest engine for the person's language leads, and a stored key removes its step", () => {
  const ukrainian = needs({ languages: ["uk"], privacy: "best", priority: "accuracy" });
  assert.equal(top("listen", ukrainian), "listen.elevenlabs-scribe");
  const before = recommendVoice(catalog(), ukrainian, env()).listen[0]!;
  assert.deepEqual(before.steps, [{ kind: "key", url: "https://elevenlabs.io/app/settings/api-keys" }]);
  const after = recommendVoice(catalog(), ukrainian, env({ keyed: ["listen.elevenlabs-scribe"] })).listen[0]!;
  assert.equal(after.ready, true);
  assert.ok(after.reasons.includes("ready") && after.reasons.includes("accurate"));
});

test("several languages: an engine that must be told one language is marked and ranked below", () => {
  const plan = recommendVoice(catalog(), needs({ languages: ["uk", "en"], mixed: true, privacy: "best" }), env());
  const deepgram = plan.listen.find((pick) => pick.offer.id === "listen.deepgram-nova")!;
  assert.ok(deepgram.gaps.some((gap) => gap.kind === "one-language"));
  assert.ok(plan.listen[0]!.offer.autoLanguage);
  // No engine documents switching mid-sentence today; the plan says so instead of promising it.
  assert.ok(plan.listen.every((pick) => pick.gaps.some((gap) => gap.kind === "no-mixing")));
});

test("speaking: the device's own voices count for what they are", () => {
  const ukrainian = needs({ languages: ["uk"], privacy: "computer" });
  const withGrade = (grade: 1 | 2 | 3) => recommendVoice(catalog(), ukrainian, env({ deviceVoices: ["uk"], deviceVoiceGrades: { uk: grade } })).speak;
  // A standard device voice does not lead over a natural one on this computer; a natural device voice does.
  assert.equal(withGrade(1)[0]?.offer.id, "speak.supertonic");
  assert.equal(withGrade(3)[0]?.offer.id, "speak.browser");
  assert.equal(withGrade(3).find((pick) => pick.offer.id === "speak.browser")?.quality, 3);
  assert.equal(withGrade(1).find((pick) => pick.offer.id === "speak.browser")?.quality, 1);
  // Reading is per sentence: several languages are no gap for a voice, unlike for a recognizer.
  const both = recommendVoice(catalog(), needs({ languages: ["uk", "en"], mixed: true, privacy: "computer" }), env()).speak;
  assert.ok(both.every((pick) => !pick.gaps.some((gap) => gap.kind === "one-language" || gap.kind === "no-mixing")));
});

test("speaking: a language the device has no voice for is not offered from the device", () => {
  const plan = recommendVoice(catalog(), needs({ languages: ["pl"], privacy: "computer" }), env({ deviceVoices: ["en"] }));
  assert.deepEqual(plan.speak.map((pick) => pick.offer.id), ["speak.supertonic", "speak.piper"]);
  // Ukrainian on this computer: the natural voice leads, the basic one is marked as such.
  const ukrainian = recommendVoice(catalog(), needs({ languages: ["uk"], privacy: "computer" }), env({ deviceVoices: [] }));
  assert.deepEqual(ukrainian.speak.map((pick) => pick.offer.id), ["speak.supertonic", "speak.piper"]);
  assert.deepEqual(ukrainian.speak[0]?.gaps, []);
  assert.deepEqual(ukrainian.speak[1]?.gaps, [{ kind: "weak-language", language: "uk" }]);
});

test("equal inputs give the same order everywhere", () => {
  const a = recommendVoice(catalog(), needs({ languages: ["de", "en"] }), env());
  const b = recommendVoice({ ...catalog(), offers: [...catalog().offers].reverse() }, needs({ languages: ["de", "en"] }), env());
  assert.deepEqual(a.listen.map((pick) => pick.offer.id), b.listen.map((pick) => pick.offer.id));
  assert.deepEqual(a.speak.map((pick) => pick.offer.id), b.speak.map((pick) => pick.offer.id));
});

test("conversation feel follows the pair of picks", () => {
  const plan = recommendVoice(catalog(), needs({ privacy: "best" }), env());
  const pick = (role: "listen" | "speak", id: string) => plan[role].find((entry) => entry.offer.id === id);
  assert.equal(conversationFeel(pick("listen", "listen.nemotron"), pick("speak", "speak.kokoro")), "fluid");
  assert.equal(conversationFeel(pick("listen", "listen.groq-whisper"), pick("speak", "speak.kokoro")), "turns");
  assert.equal(conversationFeel(pick("listen", "listen.nemotron"), pick("speak", "speak.google-chirp")), "turns");
  assert.equal(conversationFeel(undefined, pick("speak", "speak.kokoro")), "none");
});

test("a saved selection is matched to its offer; a hand-made one matches none", () => {
  const list = catalog();
  assert.equal(matchListenOffer(list, { provider: "openai-compatible", baseUrl: "https://api.groq.com/openai/v1/", model: "whisper-large-v3-turbo" })?.id, "listen.groq-whisper");
  assert.equal(matchListenOffer(list, { provider: "openai-compatible", baseUrl: "http://localhost:9000/v1", model: "whisper-large-v3-turbo" }), undefined);
  assert.equal(matchListenOffer(list, { provider: "local-nemotron", localModel: "nemotron-3.5-streaming-0.6b-560ms" })?.id, "listen.nemotron");
  assert.equal(matchListenOffer(list, { provider: "local-nemotron", localModel: "nemotron-3.5-streaming-0.6b-80ms" }), undefined);
  assert.equal(matchListenOffer(list, { provider: "wispr" }), undefined);
});

test("needs are read field by field and kept in the person's voice preferences", () => {
  assert.deepEqual(parseVoiceNeeds({ languages: ["uk-UA", "en-US", "uk"], mixed: true, privacy: "computer", priority: "speed" }),
    { languages: ["uk", "en"], mixed: true, privacy: "computer", priority: "speed" });
  assert.deepEqual(parseVoiceNeeds({ languages: [7], mixed: true, privacy: "anywhere" }, ["de-DE"]),
    { languages: ["de"], mixed: false, privacy: "free", priority: "balanced" });
  const prefs = parseVoicePrefs(JSON.stringify({ needs: { languages: ["uk"], privacy: "best" }, guideRevision: 3 }));
  assert.deepEqual(prefs.needs, { languages: ["uk"], mixed: false, privacy: "best", priority: "balanced" });
  assert.equal(prefs.guideRevision, 3);
  assert.equal(parseVoicePrefs("{}").needs, undefined);
});

test("matchListenOffer trims trailing slashes in linear time", () => {
  const started = performance.now();
  assert.equal(matchListenOffer({ offers: [] } as never, { provider: "openai-compatible", baseUrl: `x${"/".repeat(50_000)}x` }), undefined);
  assert.ok(performance.now() - started < 500);
});
