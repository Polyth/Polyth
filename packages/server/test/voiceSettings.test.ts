import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVoiceSettings } from "../src/voice.ts";

const withSettings = async (
  run: (settings: ReturnType<typeof createVoiceSettings>) => void | Promise<void>,
  env: Record<string, string | undefined> = {},
): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "polyth-voice-settings-"));
  try {
    await run(createVoiceSettings({ file: join(root, "voice.json"), env }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("new voice settings use balanced local model and no implicit secondary provider", async () => {
  await withSettings((settings) => {
    const current = settings.get();
    assert.equal(current.dictation.localModel, "nemotron-3.5-streaming-0.6b-560ms");
    assert.equal(current.dictation.contextInjection, false);
    assert.equal(current.dictation.processingPolicy, "prefer-cloud");
    assert.equal(current.dictation.fallbackProvider, undefined);
    assert.equal(current.dictation.fallbackApiKeyEnv, "");
    assert.equal(current.dictation.cloudFallback, false);
  });
});

test("legacy local cloudFallback preserves the previous ElevenLabs opt-in explicitly", async () => {
  await withSettings((settings) => {
    const saved = settings.put({
      dictation: {
        provider: "local-nemotron",
        transport: "local-worker",
        localModel: "nemotron-3.5-streaming-0.6b-80ms",
        cloudFallback: true,
      },
    });
    assert.equal(saved.dictation.processingPolicy, "prefer-local");
    assert.equal(saved.dictation.fallbackProvider, "elevenlabs");
    assert.equal(saved.dictation.fallbackApiKeyEnv, "ELEVENLABS_API_KEY");
    assert.equal(saved.dictation.cloudFallback, true);
    // Explicit old model choices remain untouched; only new profiles default to 560 ms.
    assert.equal(saved.dictation.localModel, "nemotron-3.5-streaming-0.6b-80ms");
  });
});

test("primary and fallback credentials resolve only through their own env references", async () => {
  await withSettings((settings) => {
    const saved = settings.put({
      dictation: {
        provider: "local-nemotron",
        transport: "local-worker",
        processingPolicy: "prefer-local",
        fallbackProvider: "deepgram",
        fallbackApiKeyEnv: "POLYTH_DEEPGRAM_KEY",
      },
    });
    assert.equal(saved.dictation.apiKeyEnv, "");
    assert.equal(saved.dictation.fallbackProvider, "deepgram");
    assert.equal(saved.dictation.fallbackApiKeyEnv, "POLYTH_DEEPGRAM_KEY");
    assert.equal(settings.resolveDictationProviderKey("local-nemotron"), undefined);
    assert.equal(settings.resolveDictationProviderKey("deepgram"), "deepgram-secret-value");
    assert.equal(JSON.stringify(settings.get()).includes("deepgram-secret-value"), false);
  }, { POLYTH_DEEPGRAM_KEY: "deepgram-secret-value" });
});

test("new local-only settings never infer a cloud provider even when cloud secrets exist", async () => {
  await withSettings((settings) => {
    const saved = settings.put({
      dictation: {
        provider: "local-nemotron",
        transport: "local-worker",
        processingPolicy: "local-only",
      },
    });
    assert.equal(saved.dictation.fallbackProvider, undefined);
    assert.equal(saved.dictation.fallbackApiKeyEnv, "");
    assert.equal(saved.dictation.cloudFallback, false);
    assert.equal(settings.resolveDictationProviderKey("elevenlabs"), undefined);
  }, { ELEVENLABS_API_KEY: "must-not-be-consulted" });
});

test("auto-fallback canonicalizes direct browser to server-owned auto transport", async () => {
  await withSettings((settings) => {
    const eleven = settings.put({
      dictation: {
        provider: "elevenlabs",
        transport: "direct-browser",
        processingPolicy: "auto-fallback",
      },
    });
    assert.equal(eleven.dictation.transport, "auto");

    const wispr = settings.put({
      dictation: {
        provider: "wispr",
        transport: "direct-browser",
        processingPolicy: "auto-fallback",
      },
    });
    assert.equal(wispr.dictation.transport, "auto");
  });
});

test("unsupported provider transports normalize to auto while supported direct routes survive", async () => {
  await withSettings((settings) => {
    assert.equal(settings.put({
      dictation: { provider: "speechmatics", transport: "direct-browser", processingPolicy: "prefer-cloud" },
    }).dictation.transport, "auto");
    // Deepgram exposes a direct browser transport.
    assert.equal(settings.put({
      dictation: { provider: "deepgram", transport: "direct-browser", processingPolicy: "prefer-cloud" },
    }).dictation.transport, "direct-browser");
    assert.equal(settings.put({
      dictation: { provider: "local-nemotron", transport: "server-proxy", processingPolicy: "local-only" },
    }).dictation.transport, "auto");
    assert.equal(settings.put({
      dictation: { provider: "wispr", transport: "direct-browser", processingPolicy: "prefer-cloud" },
    }).dictation.transport, "direct-browser");
  });
});

test("Soniox, Azure and Cartesia are known engines with their own key slots and default variables", async () => {
  await withSettings((settings) => {
    for (const provider of ["soniox", "azure"] as const) {
      const saved = settings.put({ dictation: { provider, transport: "direct-browser" } });
      assert.equal(saved.dictation.provider, provider);
      assert.equal(saved.dictation.transport, "auto", "neither offers a browser-direct route");
      assert.equal(saved.dictation.processingPolicy, "prefer-cloud");
      assert.equal(saved.dictation.apiKeyEnv, provider === "azure" ? "AZURE_SPEECH_KEY" : "SONIOX_API_KEY");
      assert.equal(settings.resolveDictationProviderKey(provider), `from-env-${provider}`);
    }
    settings.put({ keys: { "dictation:soniox": "typed-soniox", "dictation:azure": "typed-azure", "tts:azure": "typed-voice", "tts:cartesia": "typed-cartesia" } });
    assert.deepEqual(settings.storedKeys(), ["dictation:azure", "dictation:soniox", "tts:azure", "tts:cartesia"]);
    assert.equal(settings.resolveDictationProviderKey("azure"), "typed-azure");
    settings.put({ tts: { provider: "cartesia" } });
    assert.equal(settings.resolveKey("tts"), "typed-cartesia");
    settings.put({ tts: { provider: "azure", region: "eastus" } });
    assert.equal(settings.resolveKey("tts"), "typed-voice");
    const unknown = settings.put({ tts: { provider: "nobody" }, dictation: { provider: "nobody" } });
    assert.equal(unknown.tts.provider, "openai-compatible");
    assert.equal(unknown.dictation.provider, "elevenlabs");
    assert.throws(() => settings.put({ keys: { "dictation:cartesia": "x" } }), /unknown voice key slot/);
  }, { SONIOX_API_KEY: "from-env-soniox", AZURE_SPEECH_KEY: "from-env-azure" });
});

test("Azure regions come from a fixed list; other voices keep the AWS-style rule", async () => {
  await withSettings((settings) => {
    assert.equal("region" in settings.get().dictation, false);
    assert.equal(settings.put({ dictation: { provider: "azure", region: "WestEurope" } }).dictation.region, "westeurope");
    // A writer that does not know the field keeps it; an empty value forgets it.
    assert.equal(settings.put({ dictation: { provider: "azure" } }).dictation.region, "westeurope");
    assert.equal(settings.put({ tts: {} }).dictation.region, "westeurope");
    assert.equal(settings.put({ dictation: { provider: "soniox", fallbackProvider: "azure" } }).dictation.region, "westeurope");
    assert.equal("region" in settings.put({ dictation: { provider: "azure", region: "" } }).dictation, false);
    for (const region of ["evil.example", "eastus.evil.example", "us-east-1", "mars"]) {
      assert.throws(() => settings.put({ dictation: { provider: "azure", region } }), /dictation region is invalid/, region);
      assert.throws(() => settings.put({ tts: { provider: "azure", region } }), /text-to-speech region is invalid/, region);
    }
    assert.equal(settings.put({ tts: { provider: "azure", region: "swedencentral" } }).tts.region, "swedencentral");
    assert.throws(() => settings.put({ tts: { provider: "polly", region: "swedencentral" } }), /text-to-speech region is invalid/);
    assert.equal(settings.put({ tts: { provider: "polly", region: "eu-central-1" } }).tts.region, "eu-central-1");
  });
});

test("a failed voice settings write changes nothing and the old revision still saves", { skip: process.getuid?.() === 0 }, () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-voice-settings-"));
  const file = join(root, "voice.json");
  try {
    const settings = createVoiceSettings({ file, env: {} });
    const first = settings.put({ tts: { voice: "alloy" }, expectedRevision: 0 });
    assert.equal(first.revision, 1);

    chmodSync(root, 0o500);
    try {
      assert.throws(() => settings.put({ tts: { voice: "echo" }, keys: { stt: "sk-test-key" }, expectedRevision: 1 }));
      assert.deepEqual(settings.get(), first);
      assert.deepEqual(settings.storedKeys(), []);
    } finally {
      chmodSync(root, 0o700);
    }

    assert.equal(settings.put({ tts: { voice: "echo" }, expectedRevision: 1 }).revision, 2);
    assert.throws(() => settings.put({ tts: { voice: "nova" }, expectedRevision: 1 }), { code: "conflict" });
    const reopened = createVoiceSettings({ file, env: {} }).get();
    assert.equal(reopened.revision, 2);
    assert.equal(reopened.tts.voice, "echo");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a key migration that cannot be written keeps the settings and is saved by the next write", { skip: process.getuid?.() === 0 }, () => {
  const root = mkdtempSync(join(tmpdir(), "polyth-voice-settings-"));
  const file = join(root, "voice.json");
  const pasted = `sk-${"a1B2".repeat(12)}`;
  try {
    writeFileSync(file, JSON.stringify({ stt: { baseUrl: "https://stt.example/v1", apiKeyEnv: pasted } }));
    chmodSync(root, 0o500);
    let settings: ReturnType<typeof createVoiceSettings>;
    try {
      settings = createVoiceSettings({ file, env: {} });
    } finally {
      chmodSync(root, 0o700);
    }
    assert.equal(settings.get().stt.baseUrl, "https://stt.example/v1");
    assert.equal(settings.resolveKey("stt"), pasted);
    settings.put(settings.get());
    assert.equal(readFileSync(file, "utf8").includes(pasted), false);
    assert.equal(createVoiceSettings({ file, env: {} }).resolveKey("stt"), pasted);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
