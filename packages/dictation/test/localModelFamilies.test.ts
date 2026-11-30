// The model families beyond Parakeet and Nemotron: what the catalog pins, what
// a download keeps, and how the recognizer process builds each family and
// hands a language to the models that must be told it.

import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSttAdapter } from "../src/localNemotron.ts";
import {
  LANGUAGE_BY_CONFIG,
  localModelCatalog,
  localModelFiles,
  localModelFor,
  WHISPER_LANGUAGES,
  type LocalModelDescriptor,
} from "../src/localModelCatalog.ts";
import { createLocalModelManager } from "../src/localModels.ts";

const format = { encoding: "pcm_s16le" as const, sampleRate: 16_000, channels: 1 };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const model = (id: string): LocalModelDescriptor => {
  const found = localModelCatalog().find((entry) => entry.id === id);
  assert.ok(found, `catalog has ${id}`);
  return found;
};

test("every catalog entry pins one sherpa release archive with its size and digest", () => {
  const ids = new Set<string>();
  for (const entry of localModelCatalog()) {
    assert.equal(ids.has(entry.id), false, `${entry.id} is listed once`);
    ids.add(entry.id);
    assert.match(entry.archiveUrl, /^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\/asr-models\/[\w.-]+\.tar\.bz2$/);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${entry.id} has a SHA-256`);
    assert.ok(entry.archiveBytes > 1_000_000, `${entry.id} has a size`);
    assert.ok(entry.languages.length > 0);
    assert.ok(localModelFiles(entry.engine).length >= 2, `${entry.id} names its files`);
    // The recognizer kind, never the vendor, decides how a model runs.
    assert.equal(entry.provider, entry.recognizer === "streaming" ? "local-nemotron" : "local-parakeet");
    assert.equal(localModelFor(entry.provider, entry.id)?.id, entry.id);
  }
});

test("Whisper reads its 99 languages and is told the language; slow sizes give text at the end", () => {
  assert.equal(new Set(WHISPER_LANGUAGES).size, 99);
  for (const size of ["tiny", "base", "small", "turbo"]) {
    const entry = model(`whisper-${size}`);
    assert.equal(entry.engine.kind, "whisper");
    assert.deepEqual(localModelFiles(entry.engine), [`${size}-encoder.int8.onnx`, `${size}-decoder.int8.onnx`, `${size}-tokens.txt`]);
    assert.ok(LANGUAGE_BY_CONFIG.has(entry.engine.kind));
    assert.ok((entry.maxSegmentMs ?? Infinity) <= 30_000, "Whisper reads at most 30 s at once");
  }
  assert.notEqual(model("whisper-tiny").partials, false);
  assert.equal(model("whisper-small").partials, false);
  assert.equal(model("whisper-turbo").partials, false);
});

test("models are offered for the languages they were checked in", () => {
  assert.deepEqual([...model("canary-180m-flash-int8").languages].sort(), ["de", "en", "es", "fr"]);
  assert.deepEqual(model("moonshine-base-uk").languages, ["uk"]);
  assert.deepEqual(model("moonshine-tiny-en").languages, ["en"]);
  assert.deepEqual(model("parakeet-tdt-0.6b-v2-int8").languages, ["en"]);
  assert.ok(model("sense-voice-small-int8").languages.includes("zh"));
  // Moonshine fails past its context, so a long take is cut sooner.
  assert.ok((model("moonshine-base-uk").maxSegmentMs ?? Infinity) <= 8_000);
});

// ---- the download keeps only what the recognizer loads ----

function archive(dir: string, top: string, files: Record<string, string>): { bytes: Buffer; sha256: string } {
  const root = join(dir, "src");
  mkdirSync(join(root, top), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(root, top, name, ".."), { recursive: true });
    writeFileSync(join(root, top, name), content);
  }
  const file = join(dir, "model.tar.bz2");
  execFileSync("tar", ["-cjf", file, "-C", root, top]);
  const bytes = readFileSync(file);
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function manager(t: TestContext, files: Record<string, string>, needs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-model-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { bytes, sha256 } = archive(dir, "sherpa-onnx-fake", files);
  const entry = { id: "fake-model", label: "Fake", archiveUrl: "https://example.invalid/fake.tar.bz2", archiveBytes: bytes.byteLength, sha256 };
  const models = createLocalModelManager({
    root: join(dir, "models"),
    catalog: () => [entry],
    files: () => needs,
    availableBytes: async () => Number.MAX_SAFE_INTEGER,
    fetchFn: (async () => new Response(new Uint8Array(bytes))) as typeof fetch,
  });
  return { models, dir: join(dir, "models", "fake-model") };
}

test("an installed model keeps its files and licence and drops full-precision copies and test clips", async (t) => {
  const { models, dir } = manager(t, {
    "tiny-encoder.int8.onnx": "e", "tiny-decoder.int8.onnx": "d", "tiny-tokens.txt": "t",
    "tiny-encoder.onnx": "big", "tiny-decoder.onnx": "big", "LICENSE": "l", "test_wavs/0.wav": "w",
  }, ["tiny-encoder.int8.onnx", "tiny-decoder.int8.onnx", "tiny-tokens.txt"]);
  await models.download("fake-model");
  const status = await models.status("fake-model");
  assert.equal(status.state, "installed");
  assert.deepEqual(readdirSync(dir).sort(), ["LICENSE", "tiny-decoder.int8.onnx", "tiny-encoder.int8.onnx", "tiny-tokens.txt"]);
  assert.equal(status.diskBytes, 4, "disk use counts what stayed");
  assert.equal(typeof await models.freeBytes?.(), "number");
});

test("an archive without a file the recognizer needs is refused, not installed", async (t) => {
  const { models, dir } = manager(t, { "encoder.int8.onnx": "e" }, ["encoder.int8.onnx", "tokens.txt"]);
  await assert.rejects(() => models.download("fake-model"), /missing tokens\.txt/);
  assert.equal(existsSync(dir), false);
  assert.equal((await models.status("fake-model")).state, "failed");
});

// ---- the recognizer process builds each family ----

const FAKE_SHERPA = `
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..", "..");
const log = (line) => fs.appendFileSync(path.join(root, "log"), line + "\\n");
const kind = (config) => Object.keys(config.modelConfig).find((key) => !["numThreads", "provider", "debug", "tokens", "modelType"].includes(key));
const language = (config) => { const m = config.modelConfig[kind(config)]; return m.language ?? m.srcLang ?? "-"; };
class OfflineRecognizer {
  constructor(config) { log("load " + kind(config) + " " + language(config) + " dim " + config.featConfig.featureDim); }
  setConfig(config) { log("language " + language(config)); }
  createStream() { return { samples: 0, acceptWaveform({ samples }) { this.samples += samples.length; } }; }
  async decodeAsync(stream) { log("decode " + stream.samples); return { text: "n" + stream.samples }; }
}
class OnlineRecognizer { constructor() { log("load online"); } }
module.exports = { OfflineRecognizer, OnlineRecognizer };
`;

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function worker(t: TestContext, entry: LocalModelDescriptor) {
  const runtimeDir = mkdtempSync(join(tmpdir(), "polyth-fake-sherpa-"));
  dirs.push(runtimeDir);
  const pkg = join(runtimeDir, "node_modules", "sherpa-onnx-node");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "index.js"), FAKE_SHERPA);
  const adapter = createLocalSttAdapter({ model: entry, modelDir: runtimeDir, runtimeDir, partialIntervalMs: 0 });
  t.after(() => adapter.dispose());
  const lines = () => existsSync(join(runtimeDir, "log")) ? readFileSync(join(runtimeDir, "log"), "utf8").trim().split("\n") : [];
  return { adapter, lines };
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 1_000 && !done(); i++) await sleep(5);
  assert.ok(done(), "timed out waiting for the recognizer process");
};

// Whisper gets 0.6 s of silence after the take (9600 samples): without it the
// last syllable of a take that ends mid-breath is lost.
test("Whisper is told the take's language before it decodes, and detects one it does not list", async (t) => {
  const rig = worker(t, model("whisper-small"));
  const said = rig.adapter.createStream({ format, language: "uk-UA" });
  await said.push(new Uint8Array(3200));
  assert.equal(await said.finalize(), "n11200");
  assert.deepEqual(rig.lines(), ["load whisper  dim 80", "language uk", "decode 11200"]);
  const other = rig.adapter.createStream({ format, language: "xx" });
  await other.push(new Uint8Array(3200));
  await other.finalize();
  assert.deepEqual(rig.lines().slice(3), ["language ", "decode 11200"]);
});

test("a slow model decodes the take once, with no live passes", async (t) => {
  const rig = worker(t, model("whisper-turbo"));
  const stream = rig.adapter.createStream({ format, language: "en" });
  for (let i = 0; i < 5; i++) {
    await stream.push(new Uint8Array(3200));
    await sleep(5);
  }
  assert.equal(await stream.finalize(), "n17600");
  assert.deepEqual(rig.lines().filter((line) => line.startsWith("decode")), ["decode 17600"]);
});

test("models that find the language themselves are never told one", async (t) => {
  for (const id of ["moonshine-base-uk", "sense-voice-small-int8"]) {
    const rig = worker(t, model(id));
    const stream = rig.adapter.createStream({ format, language: "uk" });
    await stream.push(new Uint8Array(3200));
    await stream.finalize();
    await until(() => rig.lines().some((line) => line.startsWith("decode")));
    assert.equal(rig.lines().some((line) => line.startsWith("language")), false, id);
    assert.equal(rig.lines().some((line) => /^decode (9600|11200)$/.test(line)), false, `${id} gets no added silence`);
  }
});
