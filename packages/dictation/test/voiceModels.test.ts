// Settings → Voice → Listening → Models on this computer: the rows, what the
// language filter and search show, and what each action asks the server.
import test from "node:test";
import assert from "node:assert/strict";
import { catalog, guideView, mountVoice } from "./voiceDom.ts";

const { modelRows, replacementReasons, rowMatches } = await import("../widgets/VoiceModels.tsx");
const { resolveAlert } = await import("../../../apps/web/src/alerts.ts");

const needs = { languages: ["uk"], mixed: false, privacy: "computer", priority: "balanced" } as const;
const prefs = { needs, guideRevision: catalog.revision };
const local = catalog.offers.filter((offer) => offer.role === "listen" && offer.apply.kind === "listen" && offer.apply.localModel);
const model = (id: string, state: "installed" | "missing", diskBytes?: number) => ({
  id, label: id, state, downloadedBytes: 0, totalBytes: 100_000_000, ...(diskBytes ? { diskBytes } : {}),
});

test("the list has one row per local model, the one in use first, then the recommended order", () => {
  const rows = modelRows({
    offers: catalog.offers,
    ranked: ["listen.whisper-turbo", "listen.parakeet"],
    installed: ["parakeet-tdt-0.6b-v3-int8", "nemotron-3.5-streaming-0.6b-80ms"],
    downloads: [],
    selected: "listen.parakeet",
    models: [model("parakeet-tdt-0.6b-v3-int8", "installed", 640_000_000), model("nemotron-3.5-streaming-0.6b-80ms", "installed", 600_000_000)],
  });
  assert.equal(rows.length, local.length + 1, "a model on disk that no choice names still gets a row");
  assert.equal(rows[0]!.id, "parakeet-tdt-0.6b-v3-int8");
  assert.equal(rows[0]!.inUse, true);
  assert.equal(rows[0]!.diskBytes, 640_000_000);
  assert.equal(rows[1]!.id, "whisper-turbo");
  const preset = rows.find((row) => row.id === "nemotron-3.5-streaming-0.6b-80ms")!;
  assert.equal(preset.offer, null);
  assert.equal(preset.installed, true);
});

test("the language filter keeps models that hear one of the person's languages; search reads name and summary", () => {
  const rows = modelRows({ offers: catalog.offers, ranked: [], installed: [], downloads: [], selected: null, models: [] });
  const shown = (filter: string, query = "") => rows.filter((row) => rowMatches(row, filter, ["uk"], query)).map((row) => row.id);
  assert.ok(shown("mine").includes("parakeet-tdt-0.6b-v3-int8"));
  assert.ok(shown("mine").includes("moonshine-base-uk"));
  assert.equal(shown("mine").includes("moonshine-tiny-en"), false);
  assert.equal(shown("mine").includes("canary-180m-flash-int8"), false);
  assert.ok(shown("all").includes("moonshine-tiny-en"));
  assert.deepEqual(shown("all", "moonshine").sort(), ["moonshine-base-uk", "moonshine-tiny-en"]);
  assert.ok(shown("zh").includes("sense-voice-small-int8"));
  assert.ok(shown("all", "cantonese").includes("sense-voice-small-int8"), "the summary is searched");
  assert.ok(shown("all", "chinese").includes("sense-voice-small-int8"), "a language is found by its name");
  assert.equal(shown("all", "chinese").includes("parakeet-tdt-0.6b-v3-int8"), false);
});

test("a model is offered in place of another only when it is at least as good in everything the page shows", () => {
  const rows = modelRows({ offers: catalog.offers, ranked: [], installed: [], downloads: [], selected: null, models: [] });
  const row = (id: string) => rows.find((item) => item.id === id)!;
  const nemotron = row("nemotron-3.5-streaming-0.6b-560ms");
  const parakeet = row("parakeet-tdt-0.6b-v3-int8");
  assert.deepEqual(replacementReasons(nemotron, parakeet, ["uk"]), ["accuracy", "languages"]);
  assert.deepEqual(replacementReasons({ ...nemotron, diskBytes: 685_000_000 }, parakeet, ["uk"]), ["accuracy", "size", "languages"]);
  assert.equal(replacementReasons(parakeet, nemotron, ["uk"]), null, "a less accurate model is no replacement");
  assert.equal(replacementReasons(nemotron, row("whisper-turbo"), ["uk"]), null, "text after you stop does not replace text as you speak");
  assert.equal(replacementReasons(row("moonshine-base-uk"), parakeet, ["uk"]), null, "a slower model is no replacement");
  assert.equal(replacementReasons(parakeet, parakeet, ["uk"]), null);
});

test("the page shows downloaded models with their size, hides other languages behind one link, and acts on a model", async () => {
  const page = await mountVoice({
    view: guideView({
      environment: { runtime: "ready", memoryMb: 16_000, keyed: [], installedModels: ["parakeet-tdt-0.6b-v3-int8", "whisper-small"], installedVoices: [] },
      selection: { listen: "listen.parakeet", listenLabel: "Parakeet v3", listenReady: true, listenLive: true, speakServer: null },
    }),
    models: () => ({
      models: [model("parakeet-tdt-0.6b-v3-int8", "installed", 640_000_000), model("whisper-small", "installed", 700_000_000)],
      freeBytes: 12_000_000_000,
    }),
  }, { settingsTarget: { sectionId: "models" } }, prefs);
  try {
    assert.equal(page.view(), "models");
    const text = page.text();
    assert.match(text, /Models on this computer/);
    assert.match(page.container.querySelector(".vp-model-now")?.textContent ?? "", /Listening now\s*Parakeet v3/);
    assert.match(text, /On the server/);
    assert.match(text, /1\.3 GB used/);
    assert.match(text, /12 GB free/);
    const inUse = page.container.querySelector('[data-model="parakeet-tdt-0.6b-v3-int8"]')!;
    assert.ok(inUse.hasAttribute("data-in-use"));
    assert.match(inUse.textContent ?? "", /In use/);
    assert.ok(!page.button(/More for Parakeet/, inUse), "the model in use cannot be deleted from here");
    assert.equal(inUse.querySelectorAll('[role="meter"]').length, 2);
    assert.equal(page.container.querySelector('[data-model="moonshine-tiny-en"]'), null, "an English-only model is hidden for a Ukrainian speaker");

    await page.click(page.button(/Show models for other languages/));
    assert.ok(page.container.querySelector('[data-model="moonshine-tiny-en"]'));

    // Fetching a model leaves the one in use alone.
    const turbo = page.container.querySelector('[data-model="whisper-turbo"]')!;
    await page.click(page.button(/^Download$/, turbo));
    assert.deepEqual(page.sent.map((entry) => `${entry.method} ${entry.path}`), ["POST /api/dictation/models/whisper-turbo/download"]);

    // Using a downloaded one goes through the guide like any choice.
    const small = page.container.querySelector('[data-model="whisper-small"]')!;
    await page.click(page.button(/^Use$/, small));
    assert.deepEqual(page.sent.at(-1), { method: "POST", path: "/api/voice/guide/apply", body: { offer: "listen.whisper-small", languages: ["uk"] } });

    // Deleting sits behind the row's menu and asks first.
    await page.click(page.button(/More for Whisper Small/, page.container.querySelector('[data-model="whisper-small"]')!));
    const item = [...page.container.ownerDocument.querySelectorAll('[role="menuitem"]')].find((entry) => /^Delete$/.test(entry.textContent ?? ""));
    await page.click(item);
    resolveAlert(true);
    await page.settle(10);
    assert.deepEqual(page.sent.at(-1), { method: "DELETE", path: "/api/dictation/models/whisper-small", body: undefined });
  } finally {
    await page.close();
  }
});

test("a better model replaces the one in use: it is fetched and used, and the old one goes once it is here", async () => {
  const nemotron = "nemotron-3.5-streaming-0.6b-560ms";
  const parakeet = "parakeet-tdt-0.6b-v3-int8";
  const installed = (ids: string[]) => ({ runtime: "ready" as const, memoryMb: 16_000, keyed: [], installedModels: ids, installedVoices: [] });
  const page = await mountVoice({
    view: guideView({ environment: installed([nemotron]) }),
    models: () => ({ models: [model(nemotron, "installed", 685_000_000)], freeBytes: 12_000_000_000 }),
    apply: () => ({
      ...guideView({
        environment: installed([nemotron]),
        selection: { listen: "listen.parakeet", listenLabel: "Parakeet v3", listenReady: false, listenLive: true, speakServer: null },
        downloads: [{ kind: "model", id: parakeet, state: "downloading", downloadedBytes: 0, totalBytes: 487_000_000 }],
      }),
      prefs: {},
    }),
  }, { settingsTarget: { sectionId: "models" } }, prefs);
  try {
    const row = () => page.container.querySelector(`[data-model="${nemotron}"]`)!;
    assert.match(row().textContent ?? "", /Parakeet v3 does this better: more accurate, smaller, and more languages \(25\)/);
    await page.click(page.button(/^Replace$/, row()));
    resolveAlert(true);
    await page.settle(10);
    assert.deepEqual(page.sent.at(-1), { method: "POST", path: "/api/voice/guide/apply", body: { offer: "listen.parakeet", languages: ["uk"] } });
    assert.match(row().textContent ?? "", /Deleted once Parakeet v3 is ready/);
    assert.equal(page.sent.some((entry) => entry.method === "DELETE"), false, "nothing is deleted before the new model is here");

    page.script.view = guideView({
      environment: installed([nemotron, parakeet]),
      selection: { listen: "listen.parakeet", listenLabel: "Parakeet v3", listenReady: true, listenLive: true, speakServer: null },
    });
    await page.settle(1700);
    await page.settle(10);
    assert.deepEqual(page.sent.at(-1), { method: "DELETE", path: `/api/dictation/models/${nemotron}`, body: undefined });
  } finally {
    await page.close();
  }
});

test("with nothing listening yet, the first model fetched is also put to use", async () => {
  const page = await mountVoice({
    view: guideView({ selection: { listen: null, listenLabel: "", listenReady: false, listenLive: true, speakServer: null } }),
  }, { settingsTarget: { sectionId: "models" } }, prefs);
  try {
    assert.match(page.container.querySelector(".vp-model-now")?.textContent ?? "", /Nothing yet/);
    const parakeet = page.container.querySelector('[data-model="parakeet-tdt-0.6b-v3-int8"]')!;
    assert.match(parakeet.textContent ?? "", /Recommended/);
    await page.click(page.button(/Download and use/, parakeet));
    assert.deepEqual(page.sent.at(-1), { method: "POST", path: "/api/voice/guide/apply", body: { offer: "listen.parakeet", languages: ["uk"] } });
  } finally {
    await page.close();
  }
});

test("the Listening page leads to the models, and a device that cannot configure is told where they live", async () => {
  const page = await mountVoice({ view: guideView() }, { settingsTarget: { sectionId: "listening" } }, prefs);
  try {
    const line = page.container.querySelector('[data-voice-line="models"]')!;
    assert.match(line.textContent ?? "", /Downloaded: 0/);
    await page.click(page.button(/^Open$/, line));
    assert.equal(page.view(), "models");
    await page.click(page.button(/Back to Listening/));
    assert.equal(page.view(), "listening");
  } finally {
    await page.close();
  }
  const phone = await mountVoice({ view: guideView(), configurable: false }, { settingsTarget: { sectionId: "models" } }, prefs);
  try {
    assert.match(phone.text(), /computer Polyth runs on/i);
    assert.equal(phone.container.querySelector("[data-model]"), null);
  } finally {
    await phone.close();
  }
});
