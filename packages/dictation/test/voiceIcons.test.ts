// What a person decides an engine by, without knowing engines: the glyph row
// of each line, the detail card behind its name, the vendor's steps where a
// key is asked for, the region a service needs, and narrowing the list.
import test from "node:test";
import assert from "node:assert/strict";
import { catalog, guideView, mountVoice, type Script } from "./voiceDom.ts";
import type { VoiceOffer, VoiceUsageView, VoiceVendor } from "@polyth/dictation";

const {
  howToSteps, needsRegion, needsSetup, offerCard, offerGlyphs, regionStepOf, setupSteps, usageText,
} = await import("../widgets/voiceDetails.ts");
const { listeningSummary } = await import("../widgets/voiceRoles.ts");
const { listenProblem, micSetupContent } = await import("../widgets/micSetup.ts");
const { tr } = await import("../../../apps/web/src/i18n/index.ts");
const { narrowPicks } = await import("../widgets/VoiceRolePage.tsx");
const { engineVendor } = await import("../widgets/VoiceEngines.tsx");
const { clearVoiceUsageCache } = await import("../widgets/voiceGlyphs.tsx");
const { recommendVoice } = await import("@polyth/dictation");

const offer = (id: string): VoiceOffer => catalog.offers.find((entry) => entry.id === id)!;
const needs = { languages: ["uk", "en"], mixed: false, privacy: "best", priority: "balanced" } as const;
const names = (glyphs: ReturnType<typeof offerGlyphs>) => Object.fromEntries(glyphs.map((glyph) => [glyph.id, glyph]));

test("each placement and cost kind has its glyph, word and plain name", () => {
  const device = names(offerGlyphs(offer("listen.browser"), { deviceListening: "device" }));
  assert.equal(device.place!.mark, "device");
  assert.equal(device.place!.word, "On this device");
  assert.equal(device.privacy!.mark, "private");
  assert.equal(device.privacy!.label, "Nothing leaves this device");
  const maker = names(offerGlyphs(offer("listen.browser"), { deviceListening: "cloud" }));
  assert.match(maker.place!.label, /audio may go to the browser’s maker/);

  const computer = names(offerGlyphs(offer("listen.nemotron"), { steps: [{ kind: "download", bytes: 475_271_763 }], mine: ["uk", "en"] }));
  assert.equal(computer.place!.mark, "computer");
  assert.equal(computer.cost!.word, "Free");
  assert.equal(computer.cost!.label, "Costs nothing");
  assert.equal(computer.privacy!.label, "Nothing leaves this computer");
  assert.equal(computer.live!.mark, "live");
  assert.equal(computer.live!.label, "Words appear as you speak");
  assert.equal(computer.download!.word, "475 MB");
  assert.match(computer.languages!.label, /^Ukrainian: (covered|very good) · English: (covered|very good) · detects the language of each phrase$/);

  const credit = names(offerGlyphs(offer("listen.elevenlabs-scribe"), { steps: [{ kind: "key", url: "https://x.test" }] }));
  assert.equal(credit.place!.mark, "cloud");
  assert.equal(credit.cost!.word, "Free credit, then paid");
  assert.equal(credit.cost!.label, "Free to start, then paid");
  assert.doesNotMatch(credit.cost!.label, /^Free$|Costs nothing/, "free to start is never called free");
  assert.equal(credit.privacy!.mark, "unknown");
  assert.equal(credit.privacy!.label, "Retention unknown · training use unknown");
  assert.equal(credit.key!.word, "Key");
  assert.equal(credit.key!.label, "Needs a key from ElevenLabs");

  const paid = names(offerGlyphs(offer("listen.soniox")));
  assert.equal(paid.cost!.word, "Paid");
  assert.equal(paid.cost!.label, "Paid from the first use");
  assert.equal(paid.privacy!.mark, "private");

  const tier = names(offerGlyphs(offer("listen.azure"), { steps: [{ kind: "region", options: ["westeurope"] }] }));
  assert.equal(tier.cost!.label, "A free allowance covers everyday use");
  assert.equal(tier.live!.mark, "turns");
  assert.equal(tier.live!.label, "Text appears after you stop");
  assert.equal(tier.region!.word, "Region");
  assert.equal(tier.privacy!.mark, "unknown", "training unknown is not shown as no");
  assert.equal(names(offerGlyphs(offer("listen.deepgram-nova"))).privacy!.mark, "exposed");
});

test("the detail card says unknown as the vendor not saying, and never promises switching inside a sentence", () => {
  const card = offerCard(offer("listen.elevenlabs-scribe"), { mine: ["uk", "en"] });
  assert.deepEqual(card.privacy, { keeps: "the vendor does not say", trains: "the vendor does not say" });
  assert.equal(card.cost, "Free credit, then paid");
  assert.equal(card.costNote, offer("listen.elevenlabs-scribe").cost.note);
  assert.deepEqual(card.mine.map((language) => language.name), ["Ukrainian", "English"]);
  assert.match(card.checked, /2026/);
  assert.ok(card.sources.every((source) => source.host && !source.host.startsWith("www.")));
  assert.ok(card.needs.includes("A key from ElevenLabs"));
  const local = offerCard(offer("listen.nemotron"), { mine: ["uk"] });
  assert.equal(local.privacy, null);
  assert.equal(local.stays, "Nothing leaves this computer");
  assert.ok(local.needs.some((need) => /download, once/.test(need)));
  const azure = offerCard(offer("listen.azure"), { mine: ["uk"] });
  assert.ok(azure.facts.includes("On the free tier: one named language and phrases up to a minute"));
  assert.ok(azure.facts.includes("Listens for one language you name"));
  assert.ok(azure.needs.includes("The region of your Microsoft Azure resource"));
  for (const id of catalog.offers.map((entry) => entry.id)) {
    const words = JSON.stringify(offerCard(offer(id), { mine: ["uk", "en"] }));
    assert.doesNotMatch(words, /mid-sentence|inside a sentence/i);
  }
});

test("the allowance reads in plain words for each kind, and not at all when unknown", () => {
  const at = Date.UTC(2026, 11, 12, 12);
  const ok = (patch: Partial<Extract<VoiceUsageView, { state: "ok" }>>): VoiceUsageView =>
    ({ vendor: "elevenlabs", state: "ok", kind: "allowance", unit: "credits", fetchedAt: 0, ...patch });
  // The reset date follows the interface locale's own order.
  assert.match(usageText(ok({ used: 2580, limit: 10_000, resetsAt: at }))!, /^7,420 of 10,000 credits left, resets (12 December|December 12)$/);
  assert.equal(usageText(ok({ remaining: 12, unit: "hours" })), "12 hours left");
  assert.equal(usageText(ok({ kind: "balance", remaining: 12.4, unit: "usd" })), "$12.40 left on the account");
  assert.equal(usageText(ok({ kind: "spend", used: 3.2, unit: "usd" })), "$3.20 spent this month");
  assert.equal(usageText(ok({ kind: "spend", unit: "usd" })), null);
  for (const state of ["none", "no-key", "failed"] as const) assert.equal(usageText({ vendor: "x", state }), null);
  assert.equal(usageText(null), null);
});

test("a vendor's steps follow the interface language, then its base language, then English", () => {
  const groq = catalog.vendors!.groq!;
  assert.equal(howToSteps(groq, "uk")[0], groq.howTo.uk![0]);
  assert.equal(howToSteps(groq, "de")[0], groq.howTo.en[0]);
  const portuguese: VoiceVendor = { name: "P", keyUrl: "https://p.test", howTo: { en: ["en"], pt: ["pt"] } };
  assert.deepEqual(howToSteps(portuguese, "pt-BR"), ["pt"]);
  assert.deepEqual(howToSteps(undefined, "en"), []);
});

test("an offer whose region is missing is not ready, even with its key held", () => {
  const azure = offer("listen.azure");
  const held = guideView({ environment: { ...guideView().environment, keyed: [azure.id] } });
  assert.equal(needsRegion(azure, held), true);
  assert.equal(needsSetup(azure, held), true);
  assert.deepEqual(setupSteps(azure, held).map((step) => step.kind), ["region"]);
  const withRegion = guideView({ environment: { ...held.environment, regions: { listen: true } } });
  assert.equal(needsSetup(azure, withRegion), false);
  assert.equal(regionStepOf(azure, guideView({ environment: { ...held.environment, regions: { speak: true } } }))?.sameAsOther, true);

  const selected = guideView({
    environment: held.environment,
    selection: { listen: azure.id, listenLabel: azure.label, listenReady: false, speakServer: null },
  });
  const summary = listeningSummary(selected, { ...needs }, { deviceListening: "none", deviceVoices: [] });
  assert.equal(summary.wantsRegion, true);
  assert.equal(summary.wantsKey, false);
  assert.match(summary.facts, /needs a region/);
  assert.deepEqual(listenProblem(selected), { kind: "region", engine: azure.label });
  const words = micSetupContent({ kind: "region", engine: azure.label }, { canConfigure: true, canStartNow: false },
    (key, values) => tr(key as Parameters<typeof tr>[0], values));
  assert.equal(words.title, "Listening needs a region");
  assert.deepEqual(words.actions, [{ id: "key", label: "Set region" }], "it opens the Listening page, where the region is asked");

  const plan = recommendVoice(catalog, { ...needs }, { ...held.environment, deviceListening: "none", deviceVoices: [] });
  const pick = plan.listen.find((entry) => entry.offer.id === azure.id);
  assert.ok(pick, "Azure is listed for every-option needs");
  assert.equal(pick.ready, false);
});

test("the list narrows to free, local or all-languages choices and by name", () => {
  const view = guideView();
  const plan = recommendVoice(catalog, { ...needs }, { ...view.environment, deviceListening: "none", deviceVoices: [] });
  const free = narrowPicks(plan.listen, "free", "");
  assert.ok(free.length > 0 && free.every((pick) => pick.offer.cost.kind === "free" || pick.offer.cost.kind === "free-tier"));
  assert.ok(!free.some((pick) => pick.offer.cost.kind === "credit"), "free to start is not free");
  const local = narrowPicks(plan.listen, "local", "", "none");
  assert.ok(local.length > 0 && local.every((pick) => pick.offer.placement === "computer"));
  const all = narrowPicks(plan.listen, "languages", "");
  assert.ok(all.every((pick) => !pick.gaps.some((gap) => gap.kind === "language" || gap.kind === "weak-language")));
  assert.deepEqual(narrowPicks(plan.listen, "recommended", "groq").map((pick) => pick.offer.vendor), ["Groq"]);
  assert.equal(narrowPicks(plan.listen, "recommended", "").length, plan.listen.length);
});

test("a role page shows each line's glyphs with names, narrows the list and opens the card with the allowance", async () => {
  clearVoiceUsageCache();
  const asked: string[] = [];
  const script: Script = {
    view: guideView(),
    usage: (vendor) => {
      asked.push(vendor);
      return vendor === "elevenlabs"
        ? { vendor, state: "ok", kind: "allowance", used: 2580, limit: 10_000, unit: "credits", resetsAt: Date.UTC(2026, 11, 12, 12), fetchedAt: 1 }
        : { vendor, state: "none" };
    },
  };
  const page = await mountVoice(script, { settingsTarget: { sectionId: "listening" } }, { needs });
  try {
    const line = page.container.querySelector('[data-voice-role="listen.elevenlabs-scribe"]')!;
    const toolbar = line.querySelector('[role="toolbar"]')!;
    assert.equal(toolbar.getAttribute("aria-label"), `Properties of ${offer("listen.elevenlabs-scribe").label}`);
    const glyphs = [...toolbar.querySelectorAll("button.vp-glyph")];
    assert.deepEqual(glyphs.map((glyph) => glyph.getAttribute("data-glyph")), ["place", "cost", "privacy", "live", "languages", "key"]);
    assert.deepEqual(glyphs.map((glyph) => glyph.getAttribute("tabindex")), ["0", "-1", "-1", "-1", "-1", "-1"], "one tab stop per row");
    assert.equal(glyphs[1]!.getAttribute("aria-label"), "Free credit, then paid: Free to start, then paid");
    assert.equal(glyphs[2]!.getAttribute("aria-label"), "Retention unknown · training use unknown");
    assert.ok(line.querySelector("svg"), "glyphs come from the app's icon set");
    assert.deepEqual(asked, [], "the allowance is asked for only when a card opens");

    const before = page.container.querySelectorAll("[data-voice-role]").length;
    const free = [...page.container.querySelectorAll('[role="radio"]')].find((radio) => radio.textContent === "Free")!;
    await page.click(free);
    assert.equal(free.getAttribute("aria-checked"), "true");
    const shown = [...page.container.querySelectorAll("[data-voice-role]")].map((element) => element.getAttribute("data-voice-role")!);
    assert.ok(shown.length < before && shown.length > 0);
    assert.ok(shown.every((id) => ["free", "free-tier"].includes(offer(id).cost.kind)));
    await page.click([...page.container.querySelectorAll('[role="radio"]')].find((radio) => radio.textContent === "Recommended order"));

    await page.click(page.container.querySelector('[data-voice-role="listen.elevenlabs-scribe"] button.vp-offer-name'));
    await page.settle();
    const card = document.querySelector('[data-voice-card="listen.elevenlabs-scribe"]')!;
    assert.ok(card, "the card opens on a press");
    assert.match(card.textContent ?? "", /7,420 of 10,000 credits left, resets (12 December|December 12)/);
    assert.match(card.textContent ?? "", /the vendor does not say/);
    assert.match(card.textContent ?? "", /Facts checked/);
    const source = card.querySelector("a.vp-card-source")!;
    assert.equal(source.getAttribute("target"), "_blank");
    assert.equal(source.getAttribute("rel"), "noopener noreferrer");
    assert.deepEqual(asked, ["elevenlabs"]);
  } finally {
    await page.close();
  }
});

test("a role page asks only for the region when Azure's key is held, and sends it on apply", async () => {
  const azure = offer("listen.azure");
  const script: Script = {
    view: guideView({ environment: { ...guideView().environment, keyed: [azure.id], regions: {} } }),
    apply: (_body) => ({ ...script.view, environment: { ...script.view.environment, regions: { listen: true } }, prefs: {} }),
  };
  const page = await mountVoice(script, { settingsTarget: { sectionId: "listening" } }, { needs });
  try {
    await page.click(page.button(new RegExp(`Use ${azure.label}`)));
    assert.equal(page.sent.length, 0, "nothing is applied before the region is chosen");
    const form = page.container.querySelector(`[data-voice-service="${azure.id}"]`)!;
    assert.ok(form, "the region is asked for");
    assert.equal(form.querySelector('input[type="password"]'), null, "a held key is not asked again");
    assert.equal(page.button(/Save region/, form)?.disabled, true, "no region yet, no default");
    await page.choose("Region", /^westeurope$/);
    await page.click(page.button(/Save region/, form));
    assert.deepEqual(page.sent.map((entry) => entry.body), [{ offer: azure.id, languages: ["uk", "en"], region: "westeurope" }]);
  } finally {
    await page.close();
  }
});

test("with the other role's region held, Same as Voice is preselected and applying sends no region", async () => {
  const azure = offer("listen.azure");
  const script: Script = { view: guideView({ environment: { ...guideView().environment, keyed: [], regions: { speak: true } } }) };
  const page = await mountVoice(script, { settingsTarget: { sectionId: "listening" } }, { needs });
  try {
    await page.click(page.button(new RegExp(`Use ${azure.label}`)));
    const form = page.container.querySelector(`[data-voice-service="${azure.id}"]`)!;
    assert.match(form.textContent ?? "", /Same as Voice/);
    assert.ok(form.querySelector("ol.vp-howto-steps li"), "the vendor's steps come before the key");
    const link = form.querySelector('a[target="_blank"]')!;
    assert.equal(link.getAttribute("rel"), "noopener noreferrer");
    assert.match(link.textContent ?? "", /Open portal\.azure\.com/);
    await page.type(form.querySelector('input[type="password"]')!, "azure-key-0000");
    await page.click(page.button(/Save key/, form));
    assert.deepEqual(page.sent.map((entry) => entry.body), [{ offer: azure.id, languages: ["uk", "en"], key: "azure-key-0000" }]);
  } finally {
    await page.close();
  }
});

test("Engines finds each new service's steps and asks Azure's recognition region from the list", async () => {
  assert.equal(engineVendor(catalog, "listen", "soniox")?.vendor.name, "Soniox");
  assert.equal(engineVendor(catalog, "listen", "azure")?.vendor.name, "Microsoft Azure");
  assert.equal(engineVendor(catalog, "speak", "azure")?.vendor.name, "Microsoft Azure");
  assert.equal(engineVendor(catalog, "speak", "cartesia")?.vendor.name, "Cartesia");
  assert.equal(engineVendor(catalog, "listen", "openai-compatible"), undefined, "a shared adapter names no vendor");

  for (const provider of ["soniox", "azure"]) {
    const page = await mountVoice({ view: guideView(), dictation: { provider, apiKeyEnv: "" } }, { settingsTarget: { sectionId: "engines" } });
    try {
      const howTo = page.container.querySelector(`[data-voice-howto="${provider}"]`);
      assert.ok(howTo?.querySelector("ol li"), `${provider} shows its steps`);
      assert.equal(Boolean(page.container.querySelector('[data-settings-item="voice.dictation-region"]')), provider === "azure");
      if (provider === "azure") {
        await page.choose("Region", /^northeurope$/);
        assert.equal(page.button(/^Save$/), undefined, "settings autosave");
        await page.settle(250);
        const saved = page.sent.find((entry) => entry.path === "/api/settings/voice");
        assert.equal((saved?.body as { dictation: { region?: string } }).dictation.region, "northeurope");
      }
    } finally {
      await page.close();
    }
  }

  for (const provider of ["azure", "cartesia"]) {
    const page = await mountVoice({ view: guideView(), tts: { provider, region: "" } }, { settingsTarget: { sectionId: "engines" } }, { ttsEngine: "server" });
    try {
      await page.click([...page.container.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === "Voice"));
      assert.ok(page.container.querySelector(`[data-voice-howto="${provider}"] ol li`), `${provider} voices show their steps`);
    } finally {
      await page.close();
    }
  }
});
