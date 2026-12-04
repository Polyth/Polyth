// What a choice is said to be and do: composed from its data, never more than
// the offer says, and "unknown" never read as "no".
import test from "node:test";
import assert from "node:assert/strict";
import { catalog, guideView } from "./voiceDom.ts";
import { recommendVoice, type VoiceOffer } from "@polyth/dictation";

const {
  downloadProgress, gapText, offerFacts, privacyFacts, reasonLine,
} = await import("../widgets/voiceFacts.ts");
const offer = (id: string): VoiceOffer => catalog.offers.find((entry) => entry.id === id)!;

test("facts are one line of parts: place, cost, what is missing, languages", () => {
  assert.equal(
    offerFacts(offer("listen.nemotron"), { steps: [{ kind: "download", bytes: 475_271_763 }], mine: ["uk", "en"] }),
    "On this computer · audio stays here · Free · 475 MB download · Ukrainian, English and 16 more · detects the language of each phrase",
  );
  const cloud = offerFacts(offer("listen.elevenlabs-scribe"), { steps: [{ kind: "key", url: "https://example.test" }] });
  assert.match(cloud, /^Online · audio goes to ElevenLabs · Small free allowance, then paid · needs a key · many languages/);
  assert.match(offerFacts(offer("speak.google-chirp")), /text goes to Google Cloud/);
  assert.match(offerFacts(offer("listen.browser"), { deviceListening: "cloud" }), /audio may go to the browser/);
  assert.match(offerFacts(offer("listen.browser"), { deviceListening: "device" }), /audio stays here/);
});

test("unknown privacy is said to be unknown, never no", () => {
  assert.deepEqual(privacyFacts(offer("listen.elevenlabs-scribe")), ["retention unknown", "training use unknown"]);
  assert.deepEqual(privacyFacts(offer("listen.groq-whisper")), ["keeps nothing", "training use unknown"]);
  assert.deepEqual(privacyFacts(offer("listen.deepgram-nova")), ["keeps it briefly", "used for training unless you opt out"]);
  assert.deepEqual(privacyFacts(offer("listen.nemotron")), []);
});

test("nothing promises a change of language inside a sentence", () => {
  const view = guideView();
  const plan = recommendVoice(catalog, { languages: ["en", "es"], mixed: true, privacy: "best", priority: "balanced" },
    { ...view.environment, deviceListening: "cloud", deviceVoices: ["en"] });
  for (const pick of [...plan.listen, ...plan.speak]) {
    assert.doesNotMatch(`${reasonLine(pick)} ${offerFacts(pick.offer)}`, /mid-sentence|mixed|inside a sentence/i);
  }
  assert.ok(plan.listen.some((pick) => pick.gaps.some((gap) => gap.kind === "no-mixing")) || plan.speak.length > 0);
  assert.equal(gapText({ kind: "no-mixing" }), "May not follow a change of language inside a sentence");
  assert.equal(gapText({ kind: "language", language: "uk" }), "Doesn’t cover Ukrainian");
});

test("downloads read as one progress, and a failure as a failure", () => {
  const item = { kind: "model" as const, id: "m", state: "downloading", downloadedBytes: 1_200_000_000, totalBytes: 2_400_000_000 };
  assert.deepEqual(downloadProgress([item]), { text: "Downloading · 1.2 GB of 2.4 GB", fraction: 0.5, failed: null });
  assert.equal(downloadProgress([{ ...item, state: "failed", error: "disk full" }])?.failed, "disk full");
  assert.equal(downloadProgress([]), null);
});

test("a setup result line leaves out what its button and reason already say", () => {
  const steps = [{ kind: "download" as const, bytes: 475_271_763 }];
  const full = offerFacts(offer("listen.nemotron"), { steps, mine: ["uk", "en"] });
  const trimmed = offerFacts(offer("listen.nemotron"), { steps, mine: ["uk", "en"], download: false, languages: false });
  assert.match(full, /MB download/);
  assert.match(full, /Ukrainian/);
  assert.doesNotMatch(trimmed, /MB download|Ukrainian/);
  assert.match(trimmed, /On this computer/, "where the audio goes is always said");
  assert.match(trimmed, /detects the language of each phrase/);
});
