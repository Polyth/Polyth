// Azure Speech recognition over its REST endpoints with a stubbed fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AZURE_SPEECH_REGIONS, createAzureSttAdapter, DICTATION_FORMAT, DictationError, isAzureSpeechRegion, transcribeRecording } from "@polyth/dictation";
import { AZURE_SPEECH_REGIONS as HOST_REGIONS } from "../../server/src/voice.ts";
import { azureLocale } from "../src/azureSpeech.ts";

interface Call { url: string; headers: Record<string, string>; body: unknown; signal: AbortSignal | undefined }

function stub(respond: () => Response | Promise<Response> = () => ok("short"), region = "westeurope") {
  const calls: Call[] = [];
  const fetchFn = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string>, body: init?.body, signal: init?.signal ?? undefined });
    return respond();
  }) as typeof fetch;
  return { calls, adapter: createAzureSttAdapter({ apiKey: "azure-secret", region, fetchFn }) };
}

const ok = (kind: "short" | "fast") => new Response(JSON.stringify(kind === "short"
  ? { RecognitionStatus: "Success", DisplayText: "Привіт, світе.", Offset: 0, Duration: 1 }
  : { durationMilliseconds: 1, combinedPhrases: [{ text: "Привіт," }, { text: "світе." }] }), { status: 200 });

const seconds = (value: number) => new Uint8Array(value * 32_000);
const rejectsWith = (code: string) => (error: unknown) => error instanceof DictationError && error.code === code;
const definition = (call: Call) => JSON.parse(String((call.body as FormData).get("definition"))) as Record<string, unknown>;

test("the host and the package accept the same Azure regions", () => {
  assert.deepEqual([...HOST_REGIONS], [...AZURE_SPEECH_REGIONS]);
  assert.equal(isAzureSpeechRegion("westeurope"), true);
  for (const bad of ["", "evil.example", "westeurope.evil", "WestEurope", "us-east-1"]) assert.equal(isAzureSpeechRegion(bad), false, bad);
});

test("a region outside the list is refused before any request", () => {
  let called = 0;
  const fetchFn = (async () => { called += 1; return ok("short"); }) as typeof fetch;
  for (const region of ["", "attacker.example/#", "eastus.attacker.example", "mars"]) {
    assert.throws(() => createAzureSttAdapter({ apiKey: "k", region, fetchFn }), rejectsWith("provider_unavailable"), region);
  }
  assert.throws(() => createAzureSttAdapter({ apiKey: " ", region: "eastus", fetchFn }), rejectsWith("invalid_credentials"));
  assert.equal(called, 0);
});

test("Azure locales cover Ukrainian and bare languages", () => {
  assert.equal(azureLocale("uk"), "uk-UA");
  assert.equal(azureLocale("uk-UA"), "uk-UA");
  assert.equal(azureLocale("uk_ua"), "uk-UA");
  assert.equal(azureLocale("en"), "en-US");
  assert.equal(azureLocale("en-GB"), "en-GB");
  assert.equal(azureLocale("ar"), "ar-SA");
  assert.equal(azureLocale("zh-Hant-TW"), "zh-TW");
  assert.equal(azureLocale("nb"), "nb-NO");
  assert.equal(azureLocale("pl-XX"), "pl-PL");
  assert.equal(azureLocale("xx-XX"), undefined);
});

test("a short utterance in a stated language goes to the short-audio endpoint as WAV", async () => {
  const { calls, adapter } = stub();
  const text = await adapter.transcribe!({ audio: seconds(60), format: DICTATION_FORMAT, language: "uk-UA" });
  assert.equal(text, "Привіт, світе.");
  assert.equal(calls[0]!.url,
    "https://westeurope.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=uk-UA&format=simple&profanity=raw");
  assert.deepEqual(calls[0]!.headers, {
    "Ocp-Apim-Subscription-Key": "azure-secret",
    "Content-Type": "audio/wav; codecs=audio/pcm; samplerate=16000",
    Accept: "application/json",
  });
  assert.equal((calls[0]!.body as Blob).size, 44 + 60 * 32_000);
});

test("a live run buffers and sends once on finalize, with no partial text", async () => {
  const { calls, adapter } = stub();
  const stream = adapter.createStream({ format: DICTATION_FORMAT, language: "uk" });
  const chunk = Buffer.from([1, 0, 2, 0]);
  await stream.push(chunk);
  chunk.fill(9);
  await stream.push(new Uint8Array([3, 0]));
  assert.equal(stream.partial, undefined);
  assert.equal(calls.length, 0, "nothing leaves before finalize");
  assert.equal(await stream.finalize(), "Привіт, світе.");
  const wav = new Uint8Array(await (calls[0]!.body as Blob).arrayBuffer());
  assert.deepEqual([...wav.subarray(44)], [1, 0, 2, 0, 3, 0], "the writer may reuse its buffer");
  // An adapter used through the shared recording path takes the same call.
  assert.equal(await transcribeRecording(adapter, { audio: seconds(1), format: DICTATION_FORMAT, language: "uk" }), "Привіт, світе.");
});

test("longer recordings use fast transcription with the locale and custom words", async () => {
  const { calls, adapter } = stub(() => ok("fast"));
  const text = await adapter.transcribe!({
    audio: seconds(61), format: DICTATION_FORMAT, language: "uk-UA",
    context: { language: "uk-UA", keywords: ["Polyth"], glossary: { harness: "агент" }, lexicalContext: "repository text" },
  });
  assert.equal(text, "Привіт, світе.");
  assert.equal(calls[0]!.url, "https://westeurope.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15");
  assert.deepEqual(calls[0]!.headers, { "Ocp-Apim-Subscription-Key": "azure-secret" });
  assert.equal(((calls[0]!.body as FormData).get("audio") as Blob).size, 44 + 61 * 32_000);
  assert.deepEqual(definition(calls[0]!), {
    locales: ["uk-UA"], profanityFilterMode: "None", phraseList: { phrases: ["Polyth", "harness", "агент"] },
  });
});

test("auto identifies among the hinted locales, uses a single hint directly, or the multilingual model", async () => {
  const several = stub(() => ok("fast"));
  await several.adapter.transcribe!({
    audio: seconds(2), format: DICTATION_FORMAT, language: "auto",
    context: { language: "auto", localeHints: ["uk", "en-US", "uk-UA", "xx"] },
  });
  assert.deepEqual(definition(several.calls[0]!), { locales: ["uk-UA", "en-US"], profanityFilterMode: "None" });

  const one = stub();
  await one.adapter.transcribe!({ audio: seconds(2), format: DICTATION_FORMAT, context: { language: "auto", localeHints: ["uk"] } });
  assert.match(one.calls[0]!.url, /stt\.speech\.microsoft\.com.*language=uk-UA/);

  const none = stub(() => ok("fast"));
  await none.adapter.transcribe!({ audio: seconds(2), format: DICTATION_FORMAT, language: "auto" });
  assert.deepEqual(definition(none.calls[0]!).locales, []);
});

test("a region without fast transcription says what it cannot do", async () => {
  const { calls, adapter } = stub(() => ok("short"), "ukwest");
  await assert.rejects(adapter.transcribe!({ audio: seconds(61), format: DICTATION_FORMAT, language: "uk" }), rejectsWith("provider_unavailable"));
  await assert.rejects(adapter.transcribe!({ audio: seconds(2), format: DICTATION_FORMAT, language: "auto" }), rejectsWith("unsupported_language"));
  assert.equal(calls.length, 0);
  assert.equal(await adapter.transcribe!({ audio: seconds(2), format: DICTATION_FORMAT, language: "uk" }), "Привіт, світе.");
});

test("recognition statuses without words are empty text", async () => {
  const status = (value: string) => stub(() => new Response(JSON.stringify({ RecognitionStatus: value }), { status: 200 }));
  const input = { audio: seconds(1), format: DICTATION_FORMAT, language: "uk" };
  for (const value of ["NoMatch", "InitialSilenceTimeout", "BabbleTimeout"]) assert.equal(await status(value).adapter.transcribe!(input), "", value);
  await assert.rejects(status("Error").adapter.transcribe!(input), rejectsWith("provider_unavailable"));
  await assert.rejects(status("Later").adapter.transcribe!(input), rejectsWith("protocol_error"));
});

test("Azure failures map to dictation codes", async () => {
  const input = { audio: seconds(1), format: DICTATION_FORMAT, language: "uk" };
  for (const [status, body, expected] of [
    [401, "", "invalid_credentials"],
    [403, "", "invalid_credentials"],
    [429, "", "rate_limited"],
    [415, "", "audio_format_error"],
    [400, "", "provider_unavailable"],
    [400, JSON.stringify({ code: "InvalidArgument", innerError: { code: "InvalidLocale" } }), "unsupported_language"],
    [400, JSON.stringify({ innerError: { code: "AudioLengthLimitExceeded" } }), "audio_format_error"],
    [503, "", "provider_unavailable"],
  ] as const) {
    const { adapter } = stub(() => new Response(body, { status }));
    await assert.rejects(adapter.transcribe!(input), rejectsWith(expected), `${status} ${body}`);
  }
  const limited = stub(() => new Response("", { status: 429, headers: { "retry-after": "7" } }));
  await assert.rejects(limited.adapter.transcribe!(input), (error: unknown) => error instanceof DictationError && error.retryAfterMs === 7_000);
  const offline = stub(() => Promise.reject(new TypeError("fetch failed")));
  await assert.rejects(offline.adapter.transcribe!(input), rejectsWith("network_error"));
  const unlisted = stub();
  await assert.rejects(unlisted.adapter.transcribe!({ ...input, language: "xx-XX" }), rejectsWith("unsupported_language"));
  assert.equal(unlisted.calls.length, 0);
  assert.throws(() => unlisted.adapter.createStream({ format: { ...DICTATION_FORMAT, sampleRate: 24_000 } }), rejectsWith("audio_format_error"));
});

test("cancelling drops the audio and aborts a request in flight", async () => {
  const idle = stub();
  const before = idle.adapter.createStream({ format: DICTATION_FORMAT, language: "uk" });
  await before.push(new Uint8Array(4));
  before.cancel?.();
  assert.equal(await before.finalize(), "");
  assert.equal(idle.calls.length, 0);

  let signal: AbortSignal | undefined;
  const adapter = createAzureSttAdapter({
    apiKey: "k", region: "eastus",
    fetchFn: ((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, reject) => {
      signal = init?.signal ?? undefined;
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })) as typeof fetch,
  });
  const during = adapter.createStream({ format: DICTATION_FORMAT, language: "uk" });
  await during.push(new Uint8Array(4));
  const pending = during.finalize();
  during.cancel?.();
  await assert.rejects(pending, rejectsWith("session_expired"));
  assert.equal(signal?.aborted, true);
});
