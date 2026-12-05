// Azure Speech and Cartesia voices, `/api/tts/speak` for them, and the server's
// choice of Soniox and Azure recognition. Stubbed fetch only; no paid call.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVoiceSettings } from "../../server/src/voice.ts";
import type { RouteRequest } from "../../server/src/http.ts";
import { ProviderRegistry, providerCapabilities } from "../src/providers.ts";
import { voiceRoutes } from "../src/serverEntry.ts";
import { ttsProviderInfo, type TtsProviderId } from "../src/ttsCatalog.ts";
import { TtsUpstreamError, cartesiaLocale, escapeSsml, streamsPcm, synthesizeSpeech, synthesizeSpeechStream } from "../src/ttsProviders.ts";

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-cloud-voices-"));
  dirs.push(dir);
  return dir;
};

const settings = (provider: TtsProviderId, extra: Partial<{ model: string; voice: string; region: string; baseUrl: string }> = {}) => ({
  provider, baseUrl: "", model: "", voice: "", region: "", ...extra,
});

interface Sent { url: string; headers: Record<string, string>; body: string; signal: AbortSignal | undefined }

const recorder = (response: () => Response = () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })) => {
  const sent: Sent[] = [];
  const fetchFn = (async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body ?? ""),
      signal: init?.signal ?? undefined,
    });
    return response();
  }) as typeof fetch;
  return { sent, fetchFn };
};

const bytes = async (stream: ReadableStream<Uint8Array>) => [...new Uint8Array(await new Response(stream).arrayBuffer())];

test("Azure and Cartesia stream PCM and name their limits", () => {
  assert.equal(streamsPcm("azure"), true);
  assert.equal(streamsPcm("cartesia"), true);
  assert.equal(ttsProviderInfo("azure").needsRegion, true);
  assert.equal(ttsProviderInfo("azure").defaultRegion, "", "a key only works in its own region: none is guessed");
  assert.equal(ttsProviderInfo("azure").maxChars, 3_000);
  assert.equal(ttsProviderInfo("cartesia").maxChars, 3_000);
});

test("Azure sends escaped SSML to the regional host and asks for raw PCM when streaming", async () => {
  const stream = recorder();
  const out = await synthesizeSpeechStream({
    settings: settings("azure", { region: "westeurope", voice: "uk-UA-OstapNeural" }),
    text: `Тест <break time="9s"/> & 'так'\u0000\u0007`, lang: "uk-UA", key: "azure-secret", fetchFn: stream.fetchFn,
  });
  assert.equal(out.sampleRate, 24_000);
  assert.deepEqual(await bytes(out.body), [1, 2, 3, 4]);
  const sent = stream.sent[0]!;
  assert.equal(sent.url, "https://westeurope.tts.speech.microsoft.com/cognitiveservices/v1");
  assert.deepEqual(sent.headers, {
    "ocp-apim-subscription-key": "azure-secret",
    "content-type": "application/ssml+xml",
    "x-microsoft-outputformat": "raw-24khz-16bit-mono-pcm",
    "user-agent": "Polyth",
  });
  assert.equal(sent.body, '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="uk-UA">'
    + '<voice name="uk-UA-OstapNeural">Тест &lt;break time=&quot;9s&quot;/&gt; &amp; &apos;так&apos;</voice></speak>');

  const whole = recorder(() => new Response(new Uint8Array([5]), { status: 200, headers: { "content-type": "audio/mpeg" } }));
  const clip = await synthesizeSpeech({ settings: settings("azure", { region: "eastus" }), text: "hi", key: "k", fetchFn: whole.fetchFn });
  assert.equal(clip.contentType, "audio/mpeg");
  assert.equal(whole.sent[0]!.headers["x-microsoft-outputformat"], "audio-24khz-48kbitrate-mono-mp3");
  assert.match(whole.sent[0]!.body, /xml:lang="en-US"><voice name="en-US-AvaMultilingualNeural">hi</);

  const ukrainian = recorder();
  await synthesizeSpeech({ settings: settings("azure", { region: "eastus" }), text: "так", lang: "uk-UA", key: "k", fetchFn: ukrainian.fetchFn });
  assert.match(ukrainian.sent[0]!.body, /xml:lang="uk-UA"><voice name="uk-UA-PolinaNeural">/);

  const hostile = recorder();
  await synthesizeSpeech({ settings: settings("azure", { region: "eastus", voice: `x"><voice name="y` }), text: "t", key: "k", fetchFn: hostile.fetchFn });
  assert.equal(hostile.sent[0]!.body.match(/<voice /g)?.length, 1, "a voice name cannot add markup");
});

test("escapeSsml drops what XML cannot carry and keeps whole characters", () => {
  assert.equal(escapeSsml("a\u0001b\ud800c 😀\n"), "abc 😀\n");
});

test("Azure refuses a region outside the list, or no key, before any request", async () => {
  const none = recorder();
  for (const region of ["", "evil.example/?", "eastus.evil.example", "us-east-1"]) {
    const request = { settings: settings("azure", { region }), text: "x", key: "k", fetchFn: none.fetchFn };
    await assert.rejects(synthesizeSpeech(request), TtsUpstreamError, region);
    await assert.rejects(synthesizeSpeechStream(request), TtsUpstreamError, region);
  }
  await assert.rejects(synthesizeSpeech({ settings: settings("azure", { region: "eastus" }), text: "x", fetchFn: none.fetchFn }), /API key is not set/);
  await assert.rejects(synthesizeSpeech({ settings: settings("cartesia"), text: "x", fetchFn: none.fetchFn }), /API key is not set/);
  assert.equal(none.sent.length, 0);
});

test("Cartesia locales cover Ukrainian and leave auto to the model", () => {
  assert.equal(cartesiaLocale("uk-UA"), "uk-UA");
  assert.equal(cartesiaLocale("uk_ua"), "uk-UA");
  assert.equal(cartesiaLocale("uk"), "uk");
  assert.equal(cartesiaLocale("en-GB"), "en-GB");
  assert.equal(cartesiaLocale("de-AT"), "de");
  assert.equal(cartesiaLocale("auto"), undefined);
  assert.equal(cartesiaLocale(undefined), undefined);
  assert.equal(cartesiaLocale("xx"), undefined);
});

test("Cartesia asks /tts/bytes for raw PCM when streaming and MP3 otherwise", async () => {
  const stream = recorder();
  const out = await synthesizeSpeechStream({ settings: settings("cartesia"), text: "Привіт", lang: "uk-UA", key: "sk_car_test", fetchFn: stream.fetchFn });
  assert.equal(out.sampleRate, 24_000);
  assert.deepEqual(await bytes(out.body), [1, 2, 3, 4]);
  assert.equal(stream.sent[0]!.url, "https://api.cartesia.ai/tts/bytes");
  assert.deepEqual(stream.sent[0]!.headers, {
    authorization: "Bearer sk_car_test", "cartesia-version": "2026-08-14", "content-type": "application/json",
  });
  assert.deepEqual(JSON.parse(stream.sent[0]!.body), {
    model_id: "sonic-3.6", transcript: "Привіт", voice: "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4", locale: "uk-UA",
    output_format: { container: "raw", encoding: "pcm_s16le", sample_rate: 24_000 },
  });

  const whole = recorder(() => new Response(new Uint8Array([5]), { status: 200, headers: { "content-type": "audio/mpeg" } }));
  await synthesizeSpeech({ settings: settings("cartesia", { model: "sonic-3.5", voice: "voice-1" }), text: "x".repeat(4_000), lang: "auto", key: "k", fetchFn: whole.fetchFn });
  const body = JSON.parse(whole.sent[0]!.body);
  assert.equal(body.transcript.length, 3_000, "bounded by maxChars");
  assert.equal(body.model_id, "sonic-3.5");
  assert.equal(body.voice, "voice-1");
  assert.equal("locale" in body, false);
  assert.deepEqual(body.output_format, { container: "mp3", sample_rate: 44_100, bit_rate: 128_000 });
});

test("a refusal keeps the service's status and an abort reaches the request", async () => {
  for (const provider of ["azure", "cartesia"] as const) {
    for (const status of [401, 429]) {
      const refused = recorder(() => new Response("no", { status }));
      await assert.rejects(
        synthesizeSpeechStream({ settings: settings(provider, { region: "eastus" }), text: "x", key: "k", fetchFn: refused.fetchFn }),
        (error: unknown) => error instanceof TtsUpstreamError && error.status === status,
      );
    }
    const controller = new AbortController();
    const call = recorder();
    await synthesizeSpeech({ settings: settings(provider, { region: "eastus" }), text: "x", key: "k", fetchFn: call.fetchFn, signal: controller.signal });
    assert.equal(call.sent[0]!.signal, controller.signal);
  }
});

const request = (path: string, method: string, body: Record<string, unknown>) => {
  const result = { status: 0, payload: undefined as unknown, contentType: "" };
  const rc = {
    req: {},
    res: { on() {}, off() {}, writeHead(code: number, headers: Record<string, string>) { result.status = code; result.contentType = headers["content-type"]!; }, end() {} },
    url: new URL(`http://x${path}`),
    space: { userId: "usr_test" },
    path, method,
    body: async () => body,
    json: (code: number, value: unknown) => { result.status = code; result.payload = value; },
  } as unknown as RouteRequest;
  return { rc, result };
};

test("tts/speak needs an Azure region as well as a key, and uses the typed key of that service only", async () => {
  const voice = createVoiceSettings({ file: join(tmp(), "voice.json"), env: {} });
  voice.put({ tts: { provider: "azure" }, keys: { "tts:azure": "azure-typed", "tts:cartesia": "cartesia-typed" } });
  const upstream = recorder(() => new Response(new Uint8Array([5]), { status: 200, headers: { "content-type": "audio/mpeg" } }));
  const routes = voiceRoutes({ voice, providers: new ProviderRegistry(), fetchFn: upstream.fetchFn });

  const missing = request("/api/tts/speak", "POST", { text: "hi" });
  await routes(missing.rc);
  assert.equal(missing.result.status, 503);
  assert.match((missing.result.payload as { message: string }).message, /region is not set/);
  assert.equal(upstream.sent.length, 0);

  voice.put({ tts: { provider: "azure", region: "NorthEurope" } });
  await routes(request("/api/tts/speak", "POST", { text: "hi" }).rc);
  assert.equal(upstream.sent[0]!.url, "https://northeurope.tts.speech.microsoft.com/cognitiveservices/v1");
  assert.equal(upstream.sent[0]!.headers["ocp-apim-subscription-key"], "azure-typed");

  voice.put({ tts: { provider: "cartesia" } });
  await routes(request("/api/tts/speak", "POST", { text: "hi" }).rc);
  assert.equal(upstream.sent[1]!.headers.authorization, "Bearer cartesia-typed");
});

test("voice providers report Soniox and Azure as usable only with their own key, and Azure with a region", async () => {
  const voice = createVoiceSettings({ file: join(tmp(), "voice.json"), env: {} });
  const routes = voiceRoutes({ voice, providers: new ProviderRegistry() });
  const list = async () => {
    const call = request("/api/voice/providers", "GET", {});
    await routes(call.rc);
    return new Map((call.result.payload as { providers: { id: string; available: boolean; reason?: string }[] }).providers.map((item) => [item.id, item]));
  };
  voice.put({ dictation: { provider: "azure" } });
  assert.equal((await list()).get("azure")!.reason, "missing AZURE_SPEECH_KEY");
  voice.put({ dictation: { provider: "azure" }, keys: { "dictation:azure": "a", "dictation:soniox": "s" } });
  assert.equal((await list()).get("azure")!.reason, "Azure Speech region is not set");
  voice.put({ dictation: { provider: "azure", region: "eastus", fallbackProvider: "soniox", processingPolicy: "auto-fallback" } });
  const ready = await list();
  assert.equal(ready.get("azure")!.available, true);
  assert.equal(ready.get("soniox")!.available, true);
  assert.equal(providerCapabilities("azure")!.partials, false);
  assert.equal(providerCapabilities("azure")!.finalOnly, true);
  assert.equal(providerCapabilities("soniox")!.partials, true);
});
