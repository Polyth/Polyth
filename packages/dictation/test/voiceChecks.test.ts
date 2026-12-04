import { test } from "node:test";
import assert from "node:assert/strict";
import { createDictationService, type SttAdapter } from "@polyth/dictation";
import { createVoiceChecks } from "../src/voiceChecks.ts";
import { listenEndpointKey } from "../src/voiceHealth.ts";
import { createWhisperSttAdapter } from "../src/whisper.ts";
import { statusFailure } from "../src/recordingHttp.ts";

interface Rig {
  settings: { stt: { baseUrl: string }; tts: { provider: string; baseUrl: string }; dictation: { provider: "openai-compatible"; apiKeyEnv: string; localModel: string } };
  keys: Record<string, string>;
}

const rig = (baseUrl: string, keys: Record<string, string> = {}, env: Record<string, string> = {}) => {
  const state: Rig = {
    settings: {
      stt: { baseUrl },
      tts: { provider: "openai-compatible", baseUrl: "" },
      dictation: { provider: "openai-compatible", apiKeyEnv: "GROQ_API_KEY", localModel: "" },
    },
    keys: { ...keys },
  };
  const voice = {
    get: () => state.settings,
    storedKeys: () => Object.keys(state.keys),
    resolveKey: (section: "stt" | "tts" | "dictation") => state.keys[section === "dictation" ? "dictation:openai-compatible" : section === "tts" ? "tts:openai-compatible" : "stt"],
    resolveDictationProviderKey: () => state.keys["dictation:openai-compatible"] ?? (env[state.settings.dictation.apiKeyEnv] || undefined),
  };
  return { state, voice, env };
};

const GROQ = "https://api.groq.com/openai/v1";

test("a service host needs a key held for it; the legacy stt slot is not lent to it", () => {
  const { voice, env } = rig(GROQ, { stt: "legacy-from-elsewhere" });
  assert.equal(listenEndpointKey(voice, env).key, undefined);
  const checks = createVoiceChecks({ voice, env });
  assert.equal(checks.listenIssue(), "needs-key");
  // Its own variable counts; another host's does not.
  assert.equal(listenEndpointKey(voice, { GROQ_API_KEY: "g" }).key, "g");
  assert.equal(listenEndpointKey(voice, { OPENAI_API_KEY: "o" }).key, undefined);
});

test("a custom server may run without a key and may use the legacy slot", () => {
  const bare = rig("http://127.0.0.1:8080/v1");
  assert.equal(createVoiceChecks({ voice: bare.voice, env: {} }).listenIssue(), undefined);
  const lent = rig("http://127.0.0.1:8080/v1", { stt: "legacy" });
  assert.equal(listenEndpointKey(lent.voice, {}).key, "legacy");
});

test("a refused key is found by the free probe, forgotten with a new key, cleared by a passing probe", async () => {
  const { state, voice, env } = rig(GROQ, { "dictation:openai-compatible": "bad-key" });
  const calls: { url: string; auth: string | undefined }[] = [];
  let status = 401;
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: (init.headers as Record<string, string>).authorization });
    await Promise.resolve();
    return new Response("{}", { status });
  }) as unknown as typeof fetch;
  const checks = createVoiceChecks({ voice, env, fetchFn });
  assert.equal(checks.listenIssue(), undefined);
  await Promise.all([checks.check("listen"), checks.check("listen")]);
  assert.equal(calls.length, 1, "one probe in flight per role");
  assert.equal(calls[0]!.url, `${GROQ}/models`);
  assert.equal(calls[0]!.auth, "Bearer bad-key");
  assert.equal(checks.listenIssue(), "key-rejected");
  await checks.check("listen");
  assert.equal(calls.length, 1, "a fresh result is cached");
  // A new key forgets the old verdict without a call.
  state.keys["dictation:openai-compatible"] = "new-key";
  assert.equal(checks.listenIssue(), undefined);
  status = 200;
  await checks.check("listen", { force: true });
  assert.equal(calls.length, 2);
  assert.equal(checks.listenIssue(), undefined);
  status = 401;
  state.keys["dictation:openai-compatible"] = "third";
  await checks.check("listen", { force: true });
  assert.equal(checks.listenIssue(), "key-rejected");
  status = 200;
  await checks.check("listen", { force: true });
  assert.equal(checks.listenIssue(), undefined, "a passing probe clears it");
});

test("an unreachable endpoint is reported, and no key means no call", async () => {
  const held = rig(GROQ, { "dictation:openai-compatible": "k" });
  const checks = createVoiceChecks({ voice: held.voice, env: held.env, fetchFn: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch });
  await checks.check("listen");
  assert.equal(checks.listenIssue(), "unreachable");
  const none = rig(GROQ);
  let called = 0;
  const quiet = createVoiceChecks({ voice: none.voice, env: {}, fetchFn: (async () => { called++; return new Response("{}"); }) as unknown as typeof fetch });
  await quiet.check("listen");
  assert.equal(called, 0);
  assert.equal(quiet.listenIssue(), "needs-key");
});

test("a run refused with 401/403 or lost to the network is remembered", () => {
  const { voice, env } = rig(GROQ, { "dictation:openai-compatible": "k" });
  const checks = createVoiceChecks({ voice, env });
  checks.failed("listen", { code: "provider_unavailable", status: 500 });
  assert.equal(checks.listenIssue(), undefined);
  checks.failed("listen", { status: 401 });
  assert.equal(checks.listenIssue(), "key-rejected");
  checks.failed("listen", { code: "network_error" });
  assert.equal(checks.listenIssue(), "unreachable");
});

test("a batch-only engine is reported as not live, and a failed run is reported without its content", async () => {
  const whisper = createWhisperSttAdapter({
    baseUrl: GROQ,
    apiKey: "secret-key",
    fetchFn: (async () => new Response("no", { status: 401 })) as unknown as typeof fetch,
  });
  assert.equal(whisper.batchOnly, true);
  const seen: unknown[] = [];
  const service = createDictationService({ adapter: whisper, onFailure: (info) => seen.push(info) });
  const live = service.capability("stream");
  assert.equal(live.live, false);
  assert.equal(service.capability("batch").live, false);
  const streaming: SttAdapter = { engine: "stream", createStream: () => ({ push() {}, async finalize() { return ""; }, cancel() {}, partial: () => "" }) as never };
  assert.equal(createDictationService({ adapter: streaming }).capability("stream").live, true);

  const session = service.create({ mode: "batch" });
  await service.push(session.id, 1, new Uint8Array(3200));
  await assert.rejects(service.finalize(session.id));
  assert.deepEqual(seen, [{ engine: "whisper", phase: "finalize", code: "invalid_credentials", status: 401 }]);
  assert.ok(!JSON.stringify(seen).includes("secret-key"));
  assert.equal(statusFailure("x", 403, null).status, 403);
});
