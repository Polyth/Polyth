// Settings → Voice as one destination: which view a settings target opens,
// when setup is offered first, what setting up sends and saves, what a device
// that cannot configure sees, and how other packages' parts are hosted.
import test from "node:test";
import assert from "node:assert/strict";
import { VOICE_ENGINE_CHANGED_EVENT } from "@polyth/dictation";
import { catalog, guideView, mountVoice, type Script } from "./voiceDom.ts";

const { routeFromTarget } = await import("../widgets/voiceRoute.ts");
const { getVoicePrefs } = await import("../widgets/voice.tsx");
const offer = (id: string) => catalog.offers.find((entry) => entry.id === id)!;
const notReady = () => guideView({
  selection: { listen: "listen.elevenlabs-scribe", listenLabel: "ElevenLabs Scribe", listenReady: false, listenLive: true, speakServer: null },
});
const needs = { languages: ["uk", "en"], mixed: false, privacy: "computer", priority: "balanced" } as const;
/** The list without the voice that reads both languages: each needs its own. */
const twoVoices = { ...catalog, offers: catalog.offers.filter((entry) => entry.id !== "speak.supertonic") };

test("a settings target names the view by section, and an old item by where its setting lives", () => {
  assert.deepEqual(routeFromTarget(undefined), { view: "landing" });
  for (const view of ["landing", "setup", "listening", "voice"] as const) {
    assert.deepEqual(routeFromTarget({ sectionId: view }), { view });
  }
  assert.deepEqual(routeFromTarget({ sectionId: "engines" }), { view: "engines", tab: "listening" });
  assert.deepEqual(routeFromTarget({ itemId: "voice.engines.routing", sectionId: "engines" }), { view: "engines", tab: "routing" });
  assert.deepEqual(routeFromTarget({ itemId: "voice.dictation-key" }), { view: "engines", tab: "listening" });
  assert.deepEqual(routeFromTarget({ itemId: "voice.ttsEngine" }), { view: "engines", tab: "voice" });
  assert.deepEqual(routeFromTarget({ itemId: "voice.pitch" }), { view: "voice" });
  assert.deepEqual(routeFromTarget({ itemId: "voice.dictation" }), { view: "listening" });
  assert.deepEqual(routeFromTarget({ itemId: "voice.dictation-mode" }), { view: "landing" });
  assert.deepEqual(routeFromTarget({ sectionId: "conversation" }, ["conversation"]), { view: "section", id: "conversation" });
  assert.deepEqual(routeFromTarget({ sectionId: "conversation" }), { view: "landing" });
});

test("the page opens the target's view, follows a new target, and its back link returns to the landing", async () => {
  const page = await mountVoice({ view: guideView() }, {}, { guideRevision: catalog.revision });
  try {
    assert.equal(page.view(), "landing");
    await page.render({ settingsTarget: { sectionId: "listening" } });
    assert.equal(page.view(), "listening");
    assert.ok(page.container.querySelector('[data-settings-item="voice.dictation"]'));
    await page.render({ settingsTarget: { sectionId: "engines" } });
    assert.equal(page.view(), null, "engines draws its own tabs");
    assert.match(page.text(), /Engines and keys/);
    assert.equal(page.container.querySelectorAll('[role="tab"]').length, 4);
    await page.click(page.button(/Back to Voice/));
    assert.equal(page.view(), "landing");
    await page.click(page.button(/Change Voice, now/));
    assert.equal(page.view(), "voice");
    await page.render({ settingsTarget: { sectionId: "setup" } });
    assert.equal(page.view(), "setup");
  } finally {
    await page.close();
  }
});

test("setup is offered first only while nothing can listen and no choice was ever made", async () => {
  const fresh = await mountVoice({ view: notReady() });
  try {
    assert.equal(fresh.view(), "first-run");
    assert.ok(fresh.button(/Get started/));
    assert.ok(fresh.button(/Engines and keys/));
  } finally {
    await fresh.close();
  }
  const chosen = await mountVoice({ view: notReady() }, {}, { guideRevision: 1 });
  try {
    assert.equal(chosen.view(), "landing", "a person who chose before is not sent back to setup");
    assert.match(chosen.text(), /needs a key/);
    assert.ok(chosen.button(/Add key/));
  } finally {
    await chosen.close();
  }
  const working = await mountVoice({ view: guideView() });
  try {
    assert.equal(working.view(), "landing");
  } finally {
    await working.close();
  }
});

test("the device recognizer shortcut appears only where the plan has it, and records the list it came from", async () => {
  const without = await mountVoice({ view: notReady() });
  try {
    assert.equal(without.button(/recognizer for now/), undefined, "this DOM has no recognizer");
  } finally {
    await without.close();
  }
  const script: Script = {
    view: notReady(),
    dictation: { provider: "web-speech", processingPolicy: "browser-fallback" },
    apply: () => ({ ...guideView({ selection: { listen: "listen.browser", listenLabel: "Browser recognition", listenReady: true, listenLive: true, speakServer: null } }), prefs: {} }),
  };
  const { Window } = await import("happy-dom");
  const original = Object.getOwnPropertyDescriptor(Window.prototype, "SpeechRecognition");
  Object.defineProperty(Window.prototype, "SpeechRecognition", { configurable: true, value: function SpeechRecognition() {} });
  const page = await mountVoice(script, {}, { needs: { ...needs, privacy: "free" } });
  try {
    await page.click(page.button(/recognizer for now/));
    const applied = page.sent.filter((entry) => entry.path === "/api/voice/guide/apply");
    assert.deepEqual(applied.map((entry) => entry.body), [{ offer: "listen.browser", languages: ["uk", "en"] }]);
    assert.equal(getVoicePrefs().guideRevision, catalog.revision);
    assert.equal(getVoicePrefs().dictationProvider, "web-speech");
    assert.equal(page.view(), "landing");
  } finally {
    await page.close();
    if (original) Object.defineProperty(Window.prototype, "SpeechRecognition", original);
    else delete (Window.prototype as unknown as Record<string, unknown>).SpeechRecognition;
  }
});

test("setup takes the listening choice, then each voice once with its languages, and saves the answers", async () => {
  const script: Script = {
    view: { ...notReady(), catalog: twoVoices },
    apply: ({ offer: id, languages }) => ({
      ...guideView({ catalog: twoVoices }),
      prefs: id.startsWith("speak.") ? {
        voiceByLanguage: Object.fromEntries(languages.map((language) => [language, {
          engine: "local", lang: language,
          localVoice: (offer(id).apply as { localVoices: Record<string, string> }).localVoices[language],
        }])),
      } : {},
    }),
  };
  const page = await mountVoice(script, {}, { needs });
  try {
    await page.click(page.button(/Get started/));
    assert.equal(page.container.querySelector("[data-voice-step]")?.getAttribute("data-voice-step"), "languages");
    assert.equal(getVoicePrefs().guideRevision, undefined);
    await page.click(page.button(/Continue/));
    const checked = page.container.querySelector('[role="radio"][aria-checked="true"]');
    assert.match(checked?.textContent ?? "", /Only on this computer/);
    await page.click(page.button(/Show my setup/));
    assert.match(page.text(), /Parakeet v3/);
    assert.match(page.text(), /Piper/);
    assert.match(page.text(), /Kokoro/);
    assert.equal(page.sent.length, 0, "nothing is taken before the person says so");
    await page.click(page.button(/Download and set up · /));
    assert.deepEqual(page.sent.filter((entry) => entry.path === "/api/voice/guide/apply").map((entry) => entry.body), [
      { offer: "listen.parakeet", languages: ["uk", "en"] },
      { offer: "speak.piper", languages: ["uk"] },
      { offer: "speak.kokoro", languages: ["en"] },
    ]);
    const prefs = getVoicePrefs();
    assert.deepEqual(prefs.needs, needs);
    assert.equal(prefs.guideRevision, catalog.revision);
    assert.deepEqual(Object.keys(prefs.voiceByLanguage ?? {}), ["uk", "en"]);
    assert.equal(prefs.ttsEngine, "local");
    assert.equal(prefs.localVoice, (offer("speak.piper").apply as { localVoices: Record<string, string> }).localVoices.uk);
    assert.equal(page.container.querySelector("[data-voice-step]")?.getAttribute("data-voice-step"), "try");
  } finally {
    await page.close();
  }
});

test("one voice that reads every language is taken once, with all of them", async () => {
  const page = await mountVoice({ view: notReady() }, { settingsTarget: { sectionId: "setup" } }, { needs });
  try {
    await page.click(page.button(/Continue/));
    await page.click(page.button(/Show my setup/));
    await page.click(page.button(/Download and set up/));
    assert.deepEqual(page.sent.map((entry) => entry.body), [
      { offer: "listen.parakeet", languages: ["uk", "en"] },
      { offer: "speak.supertonic", languages: ["uk", "en"] },
    ]);
  } finally {
    await page.close();
  }
});

test("setup waits for downloads, then asks once for a missing key and never shows it back", async () => {
  const downloading = [{ kind: "model" as const, id: "parakeet-tdt-0.6b-v3-int8", state: "downloading", downloadedBytes: 100_000_000, totalBytes: 400_000_000 }];
  const script: Script = {
    view: notReady(),
    apply: ({ offer: id, key }) => {
      if (id !== "listen.parakeet") {
        return { ...script.view, environment: { ...script.view.environment, keyed: key ? [id] : [] }, prefs: {} };
      }
      return { ...guideView({ downloads: downloading }), prefs: {} };
    },
  };
  const page = await mountVoice(script, { settingsTarget: { sectionId: "setup" } }, { needs });
  try {
    await page.click(page.button(/Continue/));
    await page.click(page.button(/Show my setup/));
    await page.click(page.button(/Download and set up/));
    assert.equal(page.container.querySelector("[data-voice-step]")?.getAttribute("data-voice-step"), "progress");
    assert.match(page.text(), /Downloading · 100 MB of 400 MB/);
    assert.ok(page.container.querySelector('[role="progressbar"][aria-valuenow="25"]'));
    script.view = guideView();
    await page.settle(1700);
    assert.equal(page.container.querySelector("[data-voice-step]")?.getAttribute("data-voice-step"), "try");
  } finally {
    await page.close();
  }
});

test("a role page asks for a key before taking a choice that needs one", async () => {
  const script: Script = {
    view: guideView(),
    apply: ({ offer: id }) => ({
      ...guideView({
        selection: { listen: id, listenLabel: offer(id).label, listenReady: true, listenLive: true, speakServer: null },
        environment: { ...guideView().environment, keyed: [id] },
      }),
      prefs: {},
    }),
  };
  const page = await mountVoice(script, { settingsTarget: { sectionId: "listening" } }, { needs: { ...needs, privacy: "best" } });
  let announced = 0;
  window.addEventListener(VOICE_ENGINE_CHANGED_EVENT, () => { announced++; });
  try {
    await page.click(page.button(new RegExp(`^Add key: ${offer("listen.elevenlabs-scribe").label}$`)));
    assert.equal(page.sent.length, 0);
    const input = page.container.querySelector('input[type="password"]')!;
    assert.equal(input.getAttribute("autocomplete"), "off");
    const link = page.container.querySelector('a[target="_blank"]');
    assert.equal(link?.getAttribute("rel"), "noopener noreferrer");
    assert.equal(link?.getAttribute("href"), offer("listen.elevenlabs-scribe").needs.key!.url);
    const secret = "sk_test_0000000000000000";
    await page.type(input, secret);
    await page.click(page.button(/Save key/));
    assert.deepEqual(page.sent.map((entry) => entry.body), [{ offer: "listen.elevenlabs-scribe", languages: ["uk", "en"], key: secret }, { role: "listen" }], "a typed key is applied, then tried once (the free check)");
    assert.equal(page.container.querySelector('input[type="password"]'), null);
    assert.ok(!page.container.innerHTML.includes(secret), "the key is never shown back");
    assert.match(page.text(), /Key saved/);
    assert.equal(announced, 1, "the microphone is told to read its route again");
    assert.equal(getVoicePrefs().guideRevision, catalog.revision);
  } finally {
    await page.close();
  }
});

test("a device that cannot configure reads the roles and still changes the person's own settings", async () => {
  const page = await mountVoice({ view: guideView(), configurable: false }, {}, { needs });
  try {
    assert.equal(page.view(), "landing");
    assert.match(page.text(), /Set on your computer/);
    assert.equal(page.button(/^Change/), undefined);
    assert.equal(page.button(/Engines and keys/), undefined);
    assert.equal(page.button(/^Refresh$/), undefined);
    await page.choose("Speed", /Faster/);
    assert.equal(getVoicePrefs().rate, 1.2);
    await page.choose("Long replies", /Read in full/);
    assert.equal(getVoicePrefs().summarize, false);
    await page.click(page.button(/Voice settings/));
    assert.equal(page.view(), "voice");
    assert.equal(page.button(/^Use /), undefined);
    assert.ok(page.container.querySelector('[data-settings-item="voice.ttsEngine"]'), "the person's voice choices stay reachable");
    await page.render({ settingsTarget: { sectionId: "engines" } });
    assert.match(page.text(), /Set on your computer/);
    assert.equal(page.container.querySelector('[role="tab"]'), null);
    assert.equal(page.sent.length, 0);
  } finally {
    await page.close();
  }
});

test("first run on a device that cannot configure says where to set voice up, with no setup buttons", async () => {
  const page = await mountVoice({ view: notReady(), configurable: false });
  try {
    assert.equal(page.view(), "first-run");
    assert.match(page.text(), /Open Polyth on your computer to set up voice\./);
    assert.equal(page.button(/Get started|recognizer for now|Engines and keys/), undefined);
  } finally {
    await page.close();
  }
});

test("without contributions the destination has no extra part", async () => {
  const contexts: unknown[] = [];
  const Slot = ({ context }: { context?: unknown }) => { contexts.push(context); return null; };
  const page = await mountVoice({ view: guideView() }, { Slot, listSections: () => [], settingsTarget: { sectionId: "conversation" } });
  try {
    assert.equal(page.view(), "landing");
    assert.equal(contexts.length, 0);
    assert.equal(page.container.querySelector(".vp-contributed"), null);
  } finally {
    await page.close();
  }
});

test("a contributed part gets a line on the landing and its own page", async () => {
  const { createElement } = await import("react");
  const contexts: Record<string, unknown>[] = [];
  const Slot = ({ slot, context }: { slot: string; context?: Record<string, unknown> }) => {
    contexts.push({ slot, ...context });
    return context?.part === "line"
      ? createElement("button", { type: "button", onClick: context.open as () => void }, "Open conversation")
      : createElement("p", null, "Conversation settings");
  };
  const listSections = () => [{ id: "conversation", label: "Conversation" }];
  const page = await mountVoice({ view: guideView() }, { Slot, listSections });
  try {
    const line = contexts.at(-1)!;
    assert.equal(line.slot, "settings.voice.sections");
    assert.equal(line.part, "line");
    assert.equal(line.sectionId, "conversation");
    await page.click(page.button(/Open conversation/));
    assert.equal(page.view(), "section");
    assert.match(page.text(), /Conversation settings/);
    assert.equal(page.container.querySelector("h2")?.textContent, "Conversation");
    assert.equal(contexts.at(-1)!.part, "page");
    assert.equal(contexts.at(-1)!.sectionId, "conversation");
    await page.click(page.button(/Back to Voice/));
    const target = { sectionId: "conversation", itemId: "voice-mode.pause" };
    await page.render({ Slot, listSections, settingsTarget: target });
    assert.deepEqual(contexts.at(-1)!.settingsTarget, target);
  } finally {
    await page.close();
  }
});
