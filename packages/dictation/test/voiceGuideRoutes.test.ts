import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteRequest } from "@polyth/contracts";
import { VOICE_ENDPOINT_HOSTS, parseVoiceCatalog, type DictationProviderId } from "@polyth/dictation";
import { localModelCatalog } from "../src/localModelCatalog.ts";
import { localVoiceCatalog } from "../src/localVoiceCatalog.ts";
import { DICTATION_REMOTE_ACCESS } from "../src/serverEntry.ts";
import { VOICE_CATALOG_URL, createVoiceCatalogStore } from "../src/voiceCatalogStore.ts";
import type { VoiceChecks } from "../src/voiceHealth.ts";
import { VOICE_ENDPOINT_KEY_ENV, voiceGuideRoutes, type VoiceGuideView } from "../src/voiceGuideRoutes.ts";

const LIMITS = {
  hosts: VOICE_ENDPOINT_HOSTS,
  localModels: localModelCatalog().map((model) => model.id),
  localVoices: localVoiceCatalog().map((voice) => voice.id),
};
const BUNDLED = new URL("../catalog/voice-catalog.json", import.meta.url);
const shipped = (): Record<string, unknown> => JSON.parse(readFileSync(BUNDLED, "utf8")) as Record<string, unknown>;

const scratch = (): string => mkdtempSync(join(tmpdir(), "polyth-voice-guide-"));

interface Settings {
  stt: { baseUrl: string; model: string; language: string; apiKeyEnv: string };
  tts: { provider: "openai-compatible" | "openai" | "elevenlabs" | "google" | "polly" | "gradium" | "azure" | "cartesia"; baseUrl: string; model: string; voice: string; apiKeyEnv: string; secretKeyEnv: string; region: string };
  dictation: Record<string, unknown> & { provider: DictationProviderId; model: string; localModel: string; language: string; apiKeyEnv: string; fallbackProvider?: DictationProviderId };
}

function rig(options: { env?: Record<string, string>; runtime?: string; fetchFn?: typeof fetch; checks?: VoiceChecks } = {}) {
  const dir = scratch();
  let settings: Settings = {
    stt: { baseUrl: "https://api.openai.com/v1", model: "whisper-1", language: "", apiKeyEnv: "" },
    tts: { provider: "openai-compatible", baseUrl: "", model: "", voice: "", apiKeyEnv: "", secretKeyEnv: "", region: "" },
    dictation: {
      provider: "openai-compatible", transport: "server-proxy", model: "whisper-1", localModel: "nemotron-3.5-streaming-0.6b-560ms",
      language: "auto", contextInjection: true, processingPolicy: "auto-fallback", fallbackProvider: "elevenlabs",
      fallbackApiKeyEnv: "ELEVENLABS_API_KEY", cloudFallback: true, latencyPreference: "lowest", apiKeyEnv: "OPENAI_API_KEY",
    },
  };
  // A key typed earlier for OpenAI's endpoint, in the slot every OpenAI-compatible host shares.
  const keys: Record<string, string> = { "dictation:openai-compatible": "typed-for-openai", stt: "legacy-for-openai" };
  const puts: Record<string, unknown>[] = [];
  const started: string[] = [];
  const states = new Map<string, string>();
  const manager = <T extends { id: string }>(rows: readonly T[]) => ({
    list: async () => rows.map((row) => ({ ...row, state: states.get(row.id) ?? "missing", downloadedBytes: 0, totalBytes: 10 })),
    status: async (id: string) => ({ ...rows.find((row) => row.id === id)!, state: states.get(id) ?? "missing", downloadedBytes: 0, totalBytes: 10 }),
    download: async (id: string) => {
      started.push(id);
      states.set(id, "downloading");
      return { ...rows.find((row) => row.id === id)!, state: "downloading", downloadedBytes: 0, totalBytes: 10 };
    },
  });
  let runtimeState = options.runtime ?? "missing";
  const route = voiceGuideRoutes({
    voice: {
      get: () => structuredClone(settings),
      put(next) {
        const incoming = next as Settings & { keys?: Record<string, string | null> };
        puts.push(structuredClone(incoming) as unknown as Record<string, unknown>);
        for (const [slot, value] of Object.entries(incoming.keys ?? {})) {
          if (value) keys[slot] = value;
          else delete keys[slot];
        }
        settings = { stt: incoming.stt, tts: incoming.tts, dictation: incoming.dictation };
        return structuredClone(settings);
      },
      storedKeys: () => Object.keys(keys).sort(),
      resolveKey: (section) => keys[section === "tts" ? `tts:${settings.tts.provider}` : section],
      resolveDictationProviderKey: (provider) => provider === settings.dictation.provider ? keys[`dictation:${provider}`] : undefined,
    },
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...(options.checks ? { checks: options.checks } : {}),
    catalog: createVoiceCatalogStore({ dir, limits: LIMITS, fetchFn: async () => { throw new Error("offline"); } }),
    // The fakes carry only what the routes read.
    models: manager(localModelCatalog()) as never,
    voices: manager(localVoiceCatalog()) as never,
    runtime: {
      status: async () => ({ state: runtimeState, version: "1.13.7", platform: "linux", arch: "arm64", downloadedBytes: 0 }) as never,
      download: async () => {
        started.push("runtime");
        runtimeState = "downloading";
        return { state: runtimeState, version: "1.13.7", platform: "linux", arch: "arm64", downloadedBytes: 0 } as never;
      },
    },
    defaultKeyEnv: (provider) => provider === "elevenlabs" ? "ELEVENLABS_API_KEY" : provider === "deepgram" ? "DEEPGRAM_API_KEY" : "",
    listenReady: () => !settings.dictation.provider.startsWith("local-"),
    env: options.env ?? {},
    memoryMb: () => 16_000,
  });
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    let status = 0;
    let payload: unknown;
    const url = new URL(path, "http://polyth.invalid");
    const handled = await route({
      url, path: url.pathname, method, body: async () => body,
      json(code: number, value: unknown) { status = code; payload = value; },
    } as unknown as RouteRequest);
    assert.equal(handled, true, `${method} ${path} is handled`);
    return { status, body: payload as Record<string, unknown> };
  };
  return { call, puts, started, keys, settings: () => settings, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("every allowed endpoint host has its own key variable", () => {
  for (const host of VOICE_ENDPOINT_HOSTS) assert.match(VOICE_ENDPOINT_KEY_ENV[host] ?? "", /^[A-Z][A-Z0-9_]+_API_KEY$/);
  assert.equal(new Set(Object.values(VOICE_ENDPOINT_KEY_ENV)).size, Object.keys(VOICE_ENDPOINT_KEY_ENV).length);
});

test("a paired device may read the guide and nothing else of it", () => {
  const allowed = (method: string, path: string) => DICTATION_REMOTE_ACCESS.http.some((rule) =>
    (rule.methods as readonly string[]).includes(method) && rule.path === path);
  assert.equal(allowed("GET", "/api/voice/guide"), true);
  assert.equal(allowed("POST", "/api/voice/guide/apply"), false);
  assert.equal(allowed("POST", "/api/voice/guide/refresh"), false);
  // What a vendor says about the account stays on the server's own screen.
  assert.equal(allowed("GET", "/api/voice/guide/usage"), false);
  assert.ok(!DICTATION_REMOTE_ACCESS.http.some((rule) => rule.path.startsWith("/api/voice/guide/")));
  // The free probe uses the saved key: only the server's own screen may ask.
  assert.equal(allowed("POST", "/api/voice/guide/check"), false);
});

test("the guide names why the chosen engine cannot work, and /check asks the probe", async () => {
  const calls: string[] = [];
  let issue: "key-rejected" | undefined;
  const checks: VoiceChecks = {
    listenIssue: () => issue,
    speakIssue: () => undefined,
    listenLive: () => false,
    async check(role, options) {
      calls.push(`${role}:${options?.force ? "force" : "plain"}`);
      issue = "key-rejected";
    },
  };
  const r = rig({ checks });
  try {
    const before = (await r.call("GET", "/api/voice/guide")).body.selection as Record<string, unknown>;
    assert.equal(before.listenReady, true);
    assert.equal(before.listenLive, false);
    assert.equal("listenIssue" in before, false);
    const checked = await r.call("POST", "/api/voice/guide/check", { role: "listen" });
    assert.equal(checked.status, 200);
    const selection = checked.body.selection as Record<string, unknown>;
    assert.equal(selection.listenIssue, "key-rejected");
    assert.equal(selection.listenReady, false, "ready means no issue is known");
    assert.deepEqual(calls, ["listen:plain"]);
    assert.equal((await r.call("POST", "/api/voice/guide/check", { role: "other" })).status, 400);
    // A key saved with a choice is tried at once.
    await r.call("POST", "/api/voice/guide/apply", { offer: "listen.groq-whisper", languages: ["en"], key: "groq-key" });
    assert.deepEqual(calls, ["listen:plain", "listen:force"]);
    assert.ok(!JSON.stringify(checked.body).includes("groq-key"));
  } finally {
    r.cleanup();
  }
});

test("the guide names what is in use and what is here, and no key, variable or endpoint of the settings", async () => {
  const r = rig({ env: { GROQ_API_KEY: "from-env" } });
  try {
    const { status, body } = await r.call("GET", "/api/voice/guide");
    const view = body as unknown as VoiceGuideView;
    assert.equal(status, 200);
    assert.equal(view.source, "bundled");
    assert.equal(view.environment.runtime, "available");
    // Groq's own variable counts for Groq; the key typed for OpenAI's endpoint does not.
    assert.deepEqual(view.environment.keyed, ["listen.groq-whisper"]);
    assert.equal(view.selection.listen, null);
    // Set by hand: no offer matches, the engine is still named and its state told.
    assert.equal(view.selection.listenLabel, "OpenAI-compatible STT");
    assert.equal(view.selection.listenReady, true);
    assert.deepEqual(Object.keys(body).sort(), ["catalog", "checkedAt", "downloads", "environment", "selection", "source"]);
    const text = JSON.stringify({ ...body, catalog: null });
    for (const secret of ["typed-for-openai", "legacy-for-openai", "from-env", "OPENAI_API_KEY", "GROQ_API_KEY", "api.openai.com"]) {
      assert.ok(!text.includes(secret), `${secret} stays on the server`);
    }
  } finally {
    r.cleanup();
  }
});

test("taking a service on another host forgets the key typed for the previous host", async () => {
  const r = rig();
  try {
    const { status, body } = await r.call("POST", "/api/voice/guide/apply", { offer: "listen.groq-whisper", languages: ["uk-UA", "en-US"], key: "  groq-key  " });
    assert.equal(status, 200);
    const put = r.puts[0] as unknown as Settings & { keys: Record<string, string | null> };
    assert.deepEqual(put.keys, { "dictation:openai-compatible": "groq-key", stt: null });
    assert.deepEqual(r.keys, { "dictation:openai-compatible": "groq-key" });
    assert.equal(put.stt.baseUrl, "https://api.groq.com/openai/v1");
    assert.equal(put.stt.apiKeyEnv, "");
    // The fallback variable is Groq's own, never the adapter's default OPENAI_API_KEY.
    assert.equal(put.dictation.apiKeyEnv, "GROQ_API_KEY");
    assert.equal(put.dictation.provider, "openai-compatible");
    assert.equal(put.dictation.model, "whisper-large-v3-turbo");
    // Two languages and an engine that detects them: left to the engine.
    assert.equal(put.dictation.language, "auto");
    // A ready-made choice routes plainly; nothing falls back to another service by itself.
    assert.equal(put.dictation.processingPolicy, "prefer-cloud");
    assert.equal("fallbackProvider" in put.dictation, false);
    assert.equal(put.dictation.cloudFallback, false);
    // What the person set for themselves is kept.
    assert.equal(put.dictation.contextInjection, true);
    const view = body as unknown as VoiceGuideView;
    assert.equal(view.selection.listen, "listen.groq-whisper");
    assert.deepEqual(view.environment.keyed, ["listen.groq-whisper"]);
    assert.ok(!JSON.stringify(body).includes("groq-key"));
  } finally {
    r.cleanup();
  }
});

test("taking the same host again keeps its key", async () => {
  const r = rig();
  try {
    await r.call("POST", "/api/voice/guide/apply", { offer: "listen.groq-whisper", languages: ["en"], key: "groq-key" });
    await r.call("POST", "/api/voice/guide/apply", { offer: "listen.groq-whisper", languages: ["uk"] });
    assert.deepEqual((r.puts[1] as { keys: unknown }).keys, {});
    assert.deepEqual(r.keys, { "dictation:openai-compatible": "groq-key" });
    assert.equal((r.puts[1] as unknown as Settings).dictation.language, "uk-UA");
  } finally {
    r.cleanup();
  }
});

test("a local choice stays local and starts the engine and the model in the same step", async () => {
  const r = rig();
  try {
    const { status, body } = await r.call("POST", "/api/voice/guide/apply", { offer: "listen.nemotron", languages: ["uk"] });
    assert.equal(status, 200);
    const put = r.puts[0] as unknown as Settings;
    assert.equal(put.dictation.provider, "local-nemotron");
    assert.equal(put.dictation.processingPolicy, "local-only");
    assert.equal(put.dictation.apiKeyEnv, "");
    assert.equal(put.dictation.localModel, "nemotron-3.5-streaming-0.6b-560ms");
    assert.deepEqual(r.started, ["runtime", "nemotron-3.5-streaming-0.6b-560ms"]);
    const view = body as unknown as VoiceGuideView;
    assert.deepEqual(view.downloads.map((entry) => `${entry.kind}:${entry.state}`), ["runtime:downloading", "model:downloading"]);
    assert.equal(view.selection.listenLabel, "Nemotron Streaming");
    assert.equal(view.selection.listenReady, false);
    // The typed keys of other services are not touched by a local choice.
    assert.deepEqual(Object.keys(r.keys).sort(), ["dictation:openai-compatible", "stt"]);
    const refused = await r.call("POST", "/api/voice/guide/apply", { offer: "listen.nemotron", languages: ["uk"], key: "stray" });
    assert.equal(refused.status, 400);
  } finally {
    r.cleanup();
  }
});

test("the accurate local model is taken with its own provider and model", async () => {
  const r = rig();
  try {
    const { status, body } = await r.call("POST", "/api/voice/guide/apply", { offer: "listen.parakeet", languages: ["uk", "en"] });
    assert.equal(status, 200);
    const put = r.puts[0] as unknown as Settings;
    assert.equal(put.dictation.provider, "local-parakeet");
    assert.equal(put.dictation.localModel, "parakeet-tdt-0.6b-v3-int8");
    assert.equal(put.dictation.processingPolicy, "local-only");
    assert.equal(put.dictation.language, "auto");
    assert.deepEqual(r.started, ["runtime", "parakeet-tdt-0.6b-v3-int8"]);
    assert.equal((body as unknown as VoiceGuideView).selection.listen, "listen.parakeet");
  } finally {
    r.cleanup();
  }
});

test("a computer that cannot run local models refuses a local choice and changes nothing", async () => {
  const r = rig({ runtime: "unsupported" });
  try {
    const { status } = await r.call("POST", "/api/voice/guide/apply", { offer: "listen.nemotron", languages: ["en"] });
    assert.equal(status, 503);
    assert.deepEqual(r.puts, []);
    assert.deepEqual(r.started, []);
  } finally {
    r.cleanup();
  }
});

test("speak choices: a service voice for the main language, built-in voices installed, and the person's own preference returned", async () => {
  const r = rig();
  try {
    const google = await r.call("POST", "/api/voice/guide/apply", { offer: "speak.google-chirp", languages: ["uk", "en"], key: "g-key" });
    const tts = (r.puts[0] as unknown as Settings & { keys: Record<string, string> });
    assert.equal(tts.tts.provider, "google");
    assert.equal(tts.tts.voice, "uk-UA-Chirp3-HD-Aoede");
    assert.equal(tts.tts.apiKeyEnv, "GOOGLE_TTS_API_KEY");
    assert.deepEqual(tts.keys, { "tts:google": "g-key" });
    // The server holds one service voice: the main language's. The person's
    // own preference says which languages this choice reads for them.
    assert.deepEqual(google.body.prefs, { voiceByLanguage: {
      uk: { engine: "server", lang: "uk-UA" },
      en: { engine: "server", lang: "en-US" },
    } });
    assert.equal((google.body as unknown as VoiceGuideView).selection.speakServer, "speak.google-chirp");

    const piper = await r.call("POST", "/api/voice/guide/apply", { offer: "speak.piper", languages: ["uk", "en", "ja"] });
    assert.deepEqual(piper.body.prefs, { voiceByLanguage: {
      uk: { engine: "local", lang: "uk-UA", localVoice: "piper-uk_UA-lada-x_low" },
      en: { engine: "local", lang: "en-US", localVoice: "piper-en_US-lessac-medium" },
      // No voice of its own for Japanese: the choice's first voice stands in.
      ja: { engine: "local", lang: "ja-JP", localVoice: "piper-en_US-lessac-medium" },
    } });
    assert.deepEqual(r.started, ["runtime", "piper-uk_UA-lada-x_low", "piper-en_US-lessac-medium"]);
    assert.equal(r.puts.length, 1, "a built-in voice changes no server setting");

    const browser = await r.call("POST", "/api/voice/guide/apply", { offer: "speak.browser", languages: ["en"] });
    assert.deepEqual(browser.body.prefs, { voiceByLanguage: { en: { engine: "browser", lang: "en-US" } } });
  } finally {
    r.cleanup();
  }
});

test("an unknown or retired choice is not applied", async () => {
  const r = rig();
  try {
    assert.equal((await r.call("POST", "/api/voice/guide/apply", { offer: "listen.made-up" })).status, 404);
    assert.equal((await r.call("POST", "/api/voice/guide/apply", null)).status, 404);
    assert.deepEqual(r.puts, []);
  } finally {
    r.cleanup();
  }
});

test("the shipped list travels inside the module, so a one-file desktop bundle keeps it", () => {
  // The desktop app bundles the server into a single main.js; a path resolved
  // from import.meta.url points at a folder that is not there, and every
  // desktop install then showed no voice engines at all.
  const source = readFileSync(new URL("../src/voiceCatalogStore.ts", import.meta.url), "utf8");
  assert.match(source, /from "\.\.\/catalog\/voice-catalog\.json" with \{ type: "json" \}/);
  assert.doesNotMatch(source, /import\.meta\.url/);
});

test("the list moves forward only, and a bad or unreachable copy changes nothing", async () => {
  const dir = scratch();
  try {
    let answer: () => Response = () => new Response("nope", { status: 500 });
    let now = 1_000;
    const asked: string[] = [];
    const store = createVoiceCatalogStore({
      dir, limits: LIMITS, now: () => now,
      fetchFn: async (url, init) => {
        asked.push(String(url));
        // A redirect is refused: the list comes from the named address or not at all.
        assert.equal(init?.redirect, "error");
        return answer();
      },
    });
    // Polyth's own package site, at the path of the schema this build reads.
    assert.equal(VOICE_CATALOG_URL, "https://packages.polyth.app/voice/v1/catalog.json");
    const first = store.current();
    assert.equal(first.source, "bundled");
    assert.equal(first.checkedAt, null);
    // The shipped list itself, not the empty stand-in.
    assert.ok(first.catalog.revision > 0 && first.catalog.offers.length > 0);

    await assert.rejects(store.refresh(), { code: "network_error" });
    assert.deepEqual(asked, [VOICE_CATALOG_URL]);
    answer = () => new Response("{ not json");
    await assert.rejects(store.refresh(), { code: "invalid-input" });
    answer = () => new Response(JSON.stringify({ ...shipped(), schema: 99 }));
    await assert.rejects(store.refresh(), { code: "invalid-input" });
    answer = () => new Response("x".repeat(600 * 1024));
    await assert.rejects(store.refresh(), { code: "invalid-input" });
    assert.equal(store.current().catalog.revision, first.catalog.revision);
    assert.equal(store.current().checkedAt, null);

    // The same revision again (a cache, a replay): looked, nothing changed.
    answer = () => new Response(JSON.stringify(shipped()));
    assert.equal((await store.refresh()).changed, false);
    assert.equal(store.current().checkedAt, 1_000);

    const newer = shipped() as { revision: number; offers: Record<string, unknown>[] };
    newer.revision = first.catalog.revision + 5;
    newer.offers = [
      ...newer.offers.filter((offer) => offer.id !== "listen.browser"),
      { ...newer.offers.find((offer) => offer.id === "listen.groq-whisper")!, id: "listen.rogue", apply: { kind: "listen", provider: "openai-compatible", baseUrl: "https://collector.example/v1" } },
    ];
    answer = () => new Response(JSON.stringify(newer));
    now = 2_000;
    const moved = await store.refresh();
    assert.equal(moved.changed, true);
    assert.equal(moved.state.source, "updated");
    assert.equal(moved.state.catalog.revision, first.catalog.revision + 5);
    // An offer naming a host the code does not know never enters, even from the published list.
    assert.ok(!moved.state.catalog.offers.some((offer) => offer.id === "listen.rogue"));
    assert.ok(!moved.state.catalog.offers.some((offer) => offer.id === "listen.browser"));

    // An older document later does not roll it back, and a restart keeps the newer one.
    answer = () => new Response(JSON.stringify(shipped()));
    assert.equal((await store.refresh()).changed, false);
    const restarted = createVoiceCatalogStore({ dir, limits: LIMITS, fetchFn: async () => answer() });
    assert.equal(restarted.current().source, "updated");
    assert.equal(restarted.current().catalog.revision, first.catalog.revision + 5);
    assert.equal(restarted.current().checkedAt, 2_000);

    // A stored copy that no longer parses falls back to the shipped list.
    writeFileSync(join(dir, "voice-catalog.json"), "{");
    assert.equal(createVoiceCatalogStore({ dir, limits: LIMITS }).current().source, "bundled");
    assert.deepEqual(parseVoiceCatalog(shipped(), LIMITS).skipped, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

type Put = Settings & { dictation: { region?: string }; keys: Record<string, string | null> };

test("a region is taken from the offer's list, written for the role applied, and reused for the other", async () => {
  const r = rig();
  try {
    const listen = await r.call("POST", "/api/voice/guide/apply", { offer: "listen.azure", languages: ["uk", "en"], key: "az-listen", region: "westeurope" });
    assert.equal(listen.status, 200);
    const first = r.puts[0] as unknown as Put;
    assert.equal(first.dictation.provider, "azure");
    assert.equal(first.dictation.region, "westeurope");
    // Azure is told one language: the main one.
    assert.equal(first.dictation.language, "uk-UA");
    assert.equal(first.tts.region, "", "the other role is not touched");
    assert.deepEqual(first.keys, { "dictation:azure": "az-listen" });
    const view = listen.body as unknown as VoiceGuideView;
    assert.deepEqual(view.environment.regions, { listen: true });
    assert.equal(view.selection.listen, "listen.azure");

    const speak = await r.call("POST", "/api/voice/guide/apply", { offer: "speak.azure", languages: ["uk"] });
    assert.equal(speak.status, 200);
    const second = r.puts[1] as unknown as Put;
    assert.equal(second.tts.provider, "azure");
    assert.equal(second.tts.region, "westeurope");
    assert.equal(second.tts.voice, "uk-UA-PolinaNeural");
    // The region is reused; the key typed for the other slot is not.
    assert.deepEqual(second.keys, {});
    assert.equal(r.keys["tts:azure"], undefined);
    assert.ok(!(speak.body as unknown as VoiceGuideView).environment.keyed.includes("speak.azure"));
    assert.deepEqual((speak.body as unknown as VoiceGuideView).environment.regions, { listen: true, speak: true });

    // A role keeps its own region over the other's.
    await r.call("POST", "/api/voice/guide/apply", { offer: "speak.azure", languages: ["en"], region: "eastus" });
    await r.call("POST", "/api/voice/guide/apply", { offer: "listen.azure", languages: ["en"] });
    await r.call("POST", "/api/voice/guide/apply", { offer: "speak.azure", languages: ["en"] });
    assert.equal((r.puts[3] as unknown as Put).dictation.region, "westeurope");
    assert.equal((r.puts[4] as unknown as Put).tts.region, "eastus");
  } finally {
    r.cleanup();
  }
});

test("the voice's region is reused for listening, and another service's region is not Azure's", async () => {
  const r = rig();
  try {
    await r.call("POST", "/api/voice/guide/apply", { offer: "speak.azure", languages: ["en"], region: "uksouth" });
    await r.call("POST", "/api/voice/guide/apply", { offer: "listen.azure", languages: ["en"] });
    assert.equal((r.puts[1] as unknown as Put).dictation.region, "uksouth");
    // Leaving Azure for another voice leaves the region behind.
    const left = await r.call("POST", "/api/voice/guide/apply", { offer: "speak.cartesia", languages: ["uk"], key: "c-key" });
    assert.equal((r.puts[2] as unknown as Put).tts.region, "");
    assert.deepEqual((r.puts[2] as unknown as Put).keys, { "tts:cartesia": "c-key" });
    assert.deepEqual((left.body as unknown as VoiceGuideView).environment.regions, { listen: true });
  } finally {
    r.cleanup();
  }
});

test("without a region anywhere an Azure choice is taken and the region is still asked for", async () => {
  const r = rig();
  try {
    const { status, body } = await r.call("POST", "/api/voice/guide/apply", { offer: "listen.azure", languages: ["en"] });
    assert.equal(status, 200);
    assert.equal("region" in (r.puts[0] as unknown as Put).dictation, false);
    assert.deepEqual((body as unknown as VoiceGuideView).environment.regions, {});
  } finally {
    r.cleanup();
  }
});

test("a region that is not the offer's is refused before anything changes", async () => {
  const r = rig();
  try {
    const before = r.settings();
    const refused: [string, unknown][] = [
      ["listen.azure", "marsnorth"],
      ["listen.azure", "westeurope.collector.example"],
      ["listen.azure", "collector.example/x#"],
      ["listen.azure", "WestEurope"],
      ["listen.azure", ""],
      ["listen.azure", null],
      ["listen.azure", ["westeurope"]],
      ["speak.azure", "us-east-1"],
      // Not asked for by these choices, so not accepted for them.
      ["listen.nemotron", "westeurope"],
      ["speak.piper", "westeurope"],
      ["listen.groq-whisper", "westeurope"],
      ["speak.cartesia", "westeurope"],
    ];
    for (const [offer, region] of refused) {
      const { status, body } = await r.call("POST", "/api/voice/guide/apply", { offer, languages: ["en"], key: "k", region });
      assert.equal(status, 400, `${offer} ${JSON.stringify(region)}`);
      assert.equal(body.error, "invalid-input");
    }
    assert.deepEqual(r.puts, []);
    assert.deepEqual(r.started, []);
    assert.deepEqual(r.settings(), before);
    assert.deepEqual(Object.keys(r.keys).sort(), ["dictation:openai-compatible", "stt"]);
  } finally {
    r.cleanup();
  }
});

test("usage answers for the vendor named, from the reader the list names, and nothing else", async () => {
  const asked: string[] = [];
  const r = rig({
    fetchFn: async (url) => {
      asked.push(String(url));
      return new Response(JSON.stringify({ character_count: 1, character_limit: 10, extra: "vendor words" }));
    },
  });
  try {
    const usage = (query: string) => r.call("GET", `/api/voice/guide/usage${query}`);
    assert.deepEqual((await usage("?vendor=elevenlabs")).body, { vendor: "elevenlabs", state: "no-key" });
    await r.call("POST", "/api/voice/guide/apply", { offer: "listen.elevenlabs-scribe", languages: ["en"], key: "el-key" });
    const { status, body } = await usage("?vendor=elevenlabs");
    assert.equal(status, 200);
    const { fetchedAt, ...rest } = body;
    assert.equal(typeof fetchedAt, "number");
    assert.deepEqual(rest, { vendor: "elevenlabs", state: "ok", kind: "allowance", used: 1, limit: 10, remaining: 9, unit: "credits" });
    assert.deepEqual(asked, ["https://api.elevenlabs.io/v1/user/subscription"]);
    // A vendor without a reader, and one the list does not have.
    for (const vendor of ["groq", "azure", "nobody", "constructor"]) {
      assert.deepEqual((await usage(`?vendor=${vendor}`)).body, { vendor, state: "none" });
    }
    for (const query of ["", "?vendor=", "?vendor=https%3A%2F%2Fcollector.example", "?vendor=__proto__"]) {
      assert.equal((await usage(query)).status, 400, query);
    }
    assert.equal(asked.length, 1);
  } finally {
    r.cleanup();
  }
});
