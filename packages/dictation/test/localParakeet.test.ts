import { EventEmitter } from "node:events";
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSttAdapter, type LocalSttOptions } from "../src/localNemotron.ts";
import { DEFAULT_LOCAL_MODEL_ID, DEFAULT_PARAKEET_MODEL_ID, localModelCatalog } from "../src/localModelCatalog.ts";
import { DICTATION_RECORDING_LIMITS, transcribeRecording } from "../src/streaming.ts";

const parakeet = localModelCatalog().find((model) => model.id === DEFAULT_PARAKEET_MODEL_ID)!;
const nemotron = localModelCatalog().find((model) => model.id === DEFAULT_LOCAL_MODEL_ID)!;
const format = { encoding: "pcm_s16le" as const, sampleRate: 16_000, channels: 1 };
const codeIs = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// A real child's IPC channel keeps the event loop alive; model that handle.
const channels = new Set<ReturnType<typeof setInterval>>();
after(() => { for (const channel of channels) clearInterval(channel); });

class FakeProcess extends EventEmitter {
  readonly messages: Array<Record<string, unknown>> = [];
  private readonly channel = setInterval(() => undefined, 60_000);
  connected = true;
  killed = false;
  crashOn = "";

  constructor() {
    super();
    channels.add(this.channel);
  }

  send(message: Record<string, unknown>, callback?: (error: Error | null) => void): boolean {
    this.messages.push(message);
    callback?.(null);
    if (message.type === "init") {
      queueMicrotask(() => this.emit("message", { type: "ready" }));
    } else if (message.op === this.crashOn) {
      queueMicrotask(() => this.emit("exit", 134, "SIGABRT"));
    } else {
      const value = message.op === "final" ? "привіт світ" : "";
      queueMicrotask(() => this.emit("message", { id: message.id, ok: true, value }));
    }
    return true;
  }

  partial(text: string): void {
    const open = this.messages.find((message) => message.op === "open")!;
    this.emit("message", { type: "partial", streamId: open.streamId, text });
  }

  disconnect(): void {
    this.connected = false;
    clearInterval(this.channel);
    channels.delete(this.channel);
  }

  kill(): boolean {
    this.killed = true;
    this.disconnect();
    return true;
  }
}

function faked(crashOn = "") {
  const processes: FakeProcess[] = [];
  const adapter = createLocalSttAdapter({
    model: parakeet,
    modelDir: "/models/parakeet",
    processFactory: () => {
      const child = new FakeProcess();
      child.crashOn = crashOn;
      processes.push(child);
      return child as unknown as ChildProcess;
    },
  });
  return { adapter, processes };
}

test("the offline adapter loads offline, takes no language hint and surfaces partial events", async () => {
  const { adapter, processes } = faked();
  assert.equal(adapter.engine, "local-parakeet");
  const stream = adapter.createStream({ format, language: "uk-UA" });
  await stream.push(new Uint8Array(3200));
  const child = processes[0]!;
  const init = child.messages.find((message) => message.type === "init")!;
  assert.equal((init.config as { recognizer?: string }).recognizer, "offline");
  const open = child.messages.find((message) => message.op === "open")!;
  assert.equal(open.language, undefined);
  assert.equal(open.partials, true);
  assert.equal(stream.partial?.(), "");
  child.partial("привіт");
  assert.equal(stream.partial?.(), "привіт");
  assert.equal(await stream.finalize(), "привіт світ");
  child.partial("late");
  assert.equal(stream.partial?.(), "привіт світ");
  adapter.dispose();
});

test("cancel closes the offline stream and ignores later partial events", async () => {
  const { adapter, processes } = faked();
  const stream = adapter.createStream({ format });
  await stream.push(new Uint8Array(3200));
  await stream.cancel?.();
  assert.ok(processes[0]!.messages.some((message) => message.op === "cancel"));
  processes[0]!.partial("late");
  assert.equal(stream.partial?.(), "");
  await assert.rejects(async () => { await stream.push(new Uint8Array(2)); }, codeIs("session_expired"));
  adapter.dispose();
});

for (const op of ["push", "final"]) {
  test(`a recognizer crash during ${op} is worker_crashed`, async () => {
    const { adapter, processes } = faked(op);
    const stream = adapter.createStream({ format });
    await assert.rejects(async () => {
      await stream.push(new Uint8Array(3200));
      await stream.finalize();
    }, codeIs("worker_crashed"));
    await stream.cancel?.();
    assert.equal(processes[0]!.messages.some((message) => message.op === op), true);
    adapter.dispose();
  });
}

test("an offline stream refuses audio past the recording limit", async () => {
  const { adapter, processes } = faked();
  const stream = adapter.createStream({ format });
  const limit = DICTATION_RECORDING_LIMITS.maxDurationMs * 32;
  await stream.push(new Uint8Array(limit));
  await assert.rejects(async () => { await stream.push(new Uint8Array(2)); }, codeIs("audio_format_error"));
  assert.equal(processes[0]!.messages.filter((message) => message.op === "push").length, 1);
  await stream.cancel?.();
  adapter.dispose();
});

// The tests below run the real worker source in a real child process. Only the
// sherpa package is fake: it logs every call, "recognizes" the number of samples
// it was given, waits while a `hold` file exists and exits when `crash` does.
const FAKE_SHERPA = `
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..", "..");
const log = (line) => fs.appendFileSync(path.join(root, "log"), line + "\\n");
let active = 0;
class OfflineRecognizer {
  constructor(config) { log("load offline " + config.modelConfig.modelType); }
  createStream() { return { samples: 0, acceptWaveform({ samples }) { this.samples = samples.length; } }; }
  async decodeAsync(stream) {
    active += 1;
    log("start " + stream.samples + " active " + active);
    if (fs.existsSync(path.join(root, "crash"))) process.exit(134);
    while (fs.existsSync(path.join(root, "hold"))) await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    log("end " + stream.samples);
    return { text: "n" + stream.samples };
  }
}
class OnlineRecognizer {
  constructor() { log("load online"); }
}
module.exports = { OfflineRecognizer, OnlineRecognizer };
`;

function worker(t: TestContext, options: Partial<LocalSttOptions> = {}) {
  const runtimeDir = mkdtempSync(join(tmpdir(), "polyth-fake-sherpa-"));
  const pkg = join(runtimeDir, "node_modules", "sherpa-onnx-node");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "index.js"), FAKE_SHERPA);
  const adapter = createLocalSttAdapter({ model: parakeet, modelDir: runtimeDir, runtimeDir, ...options });
  t.after(() => {
    adapter.dispose();
    rmSync(runtimeDir, { recursive: true, force: true });
  });
  const lines = () => existsSync(join(runtimeDir, "log"))
    ? readFileSync(join(runtimeDir, "log"), "utf8").trim().split("\n")
    : [];
  return {
    adapter,
    lines,
    starts: () => lines().filter((line) => line.startsWith("start ")),
    flag: (name: "hold" | "crash") => writeFileSync(join(runtimeDir, name), ""),
    release: () => rmSync(join(runtimeDir, "hold"), { force: true }),
  };
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 1_000 && !done(); i++) await sleep(5);
  assert.ok(done(), "timed out waiting for the recognizer process");
};

/** 100 ms of silence at 16 kHz: 1600 samples. */
const chunk = () => new Uint8Array(3200);

test("the catalog entry, not the caller, decides which recognizer is loaded", async (t) => {
  const offline = worker(t);
  assert.equal(await offline.adapter.health(), true);
  assert.deepEqual(offline.lines(), ["load offline nemo_transducer"]);
  const online = worker(t, { model: nemotron });
  assert.equal(online.adapter.engine, "local-nemotron");
  assert.equal(online.adapter.transcribe, undefined);
  assert.equal(await online.adapter.health(), true);
  assert.deepEqual(online.lines(), ["load online"]);
});

test("partial decodes wait for the interval and never overlap; final decodes everything", async (t) => {
  const rig = worker(t, { partialIntervalMs: 600 });
  const stream = rig.adapter.createStream({ format });
  await stream.push(chunk());
  assert.deepEqual(rig.starts(), [], "nothing is decoded before the interval");

  rig.flag("hold");
  await sleep(650);
  await stream.push(chunk());
  await until(() => rig.starts().length === 1);
  await sleep(650);
  // The interval has passed again, but the first decode is still running; the
  // pushes are answered while it runs.
  await stream.push(chunk());
  await stream.push(chunk());
  assert.deepEqual(rig.starts(), ["start 3200 active 1"]);

  rig.release();
  await until(() => stream.partial?.() === "n3200");
  await stream.push(chunk());
  await until(() => stream.partial?.() === "n8000");
  await stream.push(chunk());
  assert.equal(rig.starts().length, 2, "the next partial waits for the interval again");

  assert.equal(await stream.finalize(), "n9600");
  assert.deepEqual(rig.starts().map((line) => line.split(" ").at(-1)), ["1", "1", "1"]);
});

test("final waits for the running partial decode", async (t) => {
  const rig = worker(t, { partialIntervalMs: 0 });
  const stream = rig.adapter.createStream({ format });
  rig.flag("hold");
  await stream.push(chunk());
  await until(() => rig.starts().length === 1);
  await stream.push(chunk());
  const final = stream.finalize();
  await sleep(50);
  assert.equal(rig.starts().length, 1);
  rig.release();
  assert.equal(await final, "n3200");
  assert.deepEqual(rig.starts(), ["start 1600 active 1", "start 3200 active 1"]);
});

test("a long take is cut at a quiet spot and decoded in order", async (t) => {
  const rig = worker(t, { segmentMs: 1_000, partialIntervalMs: 60_000 });
  const stream = rig.adapter.createStream({ format });
  // 1.5 s of loud audio with silence from 0.7 s to 0.9 s.
  const samples = new Int16Array(24_000).fill(8_000);
  samples.fill(0, 11_200, 14_400);
  await stream.push(new Uint8Array(samples.buffer));
  // The first live text after a cut already covers the audio past it.
  const seen: string[] = [];
  await until(() => {
    if (stream.partial?.()) seen.push(stream.partial());
    return seen.length > 0;
  });
  const text = await stream.finalize();
  assert.equal(seen[0], text);
  const lengths = text.split(" ").map((part) => Number(part.slice(1)));
  assert.equal(lengths.length, 2);
  assert.ok(lengths[0]! >= 11_200 && lengths[0]! <= 14_400, `cut at ${lengths[0]}`);
  assert.equal(lengths[0]! + lengths[1]!, 24_000);
});

test("a recording is transcribed without partial decodes", async (t) => {
  const rig = worker(t, { partialIntervalMs: 0 });
  const text = await transcribeRecording(rig.adapter, { audio: new Uint8Array(96_000), format });
  assert.equal(text, "n48000");
  assert.deepEqual(rig.starts(), ["start 48000 active 1"]);
});

test("aborting a recording cancels it and reports the abort reason", async (t) => {
  const rig = worker(t, { segmentMs: 1_000 });
  rig.flag("hold");
  const controller = new AbortController();
  const rejected = assert.rejects(transcribeRecording(rig.adapter, {
    audio: new Uint8Array(96_000), format, signal: controller.signal,
  }), /stop now/);
  await until(() => rig.starts().length === 1);
  controller.abort(new Error("stop now"));
  await sleep(50);
  rig.release();
  await rejected;
  assert.equal(rig.starts().length, 1, "queued segments of a cancelled take are not decoded");
});

test("cancel during a decode leaves the process usable for the next take", async (t) => {
  const rig = worker(t, { partialIntervalMs: 0 });
  const first = rig.adapter.createStream({ format });
  rig.flag("hold");
  await first.push(chunk());
  await until(() => rig.starts().length === 1);
  await first.cancel?.();
  rig.release();
  const second = rig.adapter.createStream({ format });
  await second.push(chunk());
  await second.push(chunk());
  assert.equal(await second.finalize(), "n3200");
});

test("a native crash while decoding surfaces as worker_crashed", async (t) => {
  const rig = worker(t, { partialIntervalMs: 60_000 });
  const stream = rig.adapter.createStream({ format });
  await stream.push(chunk());
  await tick();
  rig.flag("crash");
  await assert.rejects(async () => { await stream.finalize(); }, codeIs("worker_crashed"));
});
