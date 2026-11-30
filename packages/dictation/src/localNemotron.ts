import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { DictationError, normalizeDictationError } from "./providers.ts";
import { DICTATION_RECORDING_LIMITS, type DictationFormat, type SttAdapter, type SttStream } from "./streaming.ts";
import { LANGUAGE_BY_CONFIG, type LocalModelDescriptor } from "./localModelCatalog.ts";

// Loads the package-owned sherpa runtime inside a child process. Shared by
// the recognizer and the built-in voice process.
export const SHERPA_LOADER_SOURCE = String.raw`
const loadSherpa = (runtimeDir) => {
  if (!runtimeDir) {
    // Test/developer compatibility only. Production wiring supplies the
    // verified package-owned runtimeDir so the main server never imports it.
    return require("sherpa-onnx-node");
  }
  const modules = path.join(runtimeDir, "node_modules");
  const coreLib = path.join(modules, "sherpa-onnx-node", "lib");
  const platformPackage = process.platform === "darwin"
    ? "sherpa-onnx-darwin-" + process.arch
    : process.platform === "linux"
      ? "sherpa-onnx-linux-" + process.arch
      : process.platform === "win32"
        ? "sherpa-onnx-win-" + process.arch
        : "";
  const platformLib = platformPackage ? path.join(modules, platformPackage, "lib") : "";
  const nativePaths = [coreLib, platformLib].filter(Boolean).join(path.delimiter);
  if (process.platform === "linux") process.env.LD_LIBRARY_PATH = nativePaths + (process.env.LD_LIBRARY_PATH ? path.delimiter + process.env.LD_LIBRARY_PATH : "");
  if (process.platform === "darwin") process.env.DYLD_LIBRARY_PATH = nativePaths + (process.env.DYLD_LIBRARY_PATH ? path.delimiter + process.env.DYLD_LIBRARY_PATH : "");
  if (process.platform === "win32") process.env.PATH = nativePaths + (process.env.PATH ? path.delimiter + process.env.PATH : "");
  return createRequire(path.join(runtimeDir, "bootstrap.cjs"))("sherpa-onnx-node");
};
`;

// The sherpa native addon lives in a CHILD PROCESS, not worker_threads. A native
// segfault/abort therefore kills only the recognizer process and cannot take the
// Polyth server with it. IPC is intentionally tiny: bounded PCM chunks and text.
const PROCESS_SOURCE = String.raw`
const { createRequire } = require("node:module");
const path = require("node:path");
${SHERPA_LOADER_SOURCE}

const send = (value) => { if (process.connected && process.send) process.send(value); };
const reply = (id, ok, value) => send(ok ? { id, ok, value } : { id, ok, error: value });
const joinText = (a, b) => {
  a = String(a || "").trim();
  b = String(b || "").trim();
  if (!a) return b;
  if (!b) return a;
  return a + " " + b;
};

let recognizer;
// Set when the model is an offline one: { partialIntervalMs, segmentSamples }.
let offline = null;
let initialized = false;
const streams = new Map();
// Offline models told their language: the spec, files and the language loaded.
let configured = null;
// Silence appended to every decode: Whisper drops the last syllable of a take
// that ends without a pause.
let tailSamples = 0;

const DEFAULT_SPEC = {
  kind: "transducer", encoder: "encoder.int8.onnx", decoder: "decoder.int8.onnx",
  joiner: "joiner.int8.onnx", tokens: "tokens.txt", featureDim: 128,
};

// The sherpa config for one catalog spec. Every name is joined under the model
// directory; names come from the package's own catalog, never from a request.
const offlineConfig = (spec, modelDir, threads, language) => {
  const file = (name) => path.join(modelDir, name);
  const base = { numThreads: threads, provider: "cpu", debug: 0 };
  const feat = (featureDim) => ({ sampleRate: 16000, featureDim });
  switch (spec.kind) {
    case "transducer":
      return { featConfig: feat(spec.featureDim || 128), modelConfig: { ...base, modelType: "nemo_transducer",
        transducer: { encoder: file(spec.encoder), decoder: file(spec.decoder), joiner: file(spec.joiner) }, tokens: file(spec.tokens) } };
    case "whisper":
      return { featConfig: feat(80), modelConfig: { ...base,
        whisper: { encoder: file(spec.encoder), decoder: file(spec.decoder), language: language === "jv" ? "jw" : (language || ""), task: "transcribe" },
        tokens: file(spec.tokens) } };
    case "canary":
      return { featConfig: feat(80), modelConfig: { ...base,
        canary: { encoder: file(spec.encoder), decoder: file(spec.decoder), srcLang: language || "en", tgtLang: language || "en", usePnc: 1 },
        tokens: file(spec.tokens) } };
    case "cohere":
      return { featConfig: feat(80), modelConfig: { ...base,
        cohereTranscribe: { encoder: file(spec.encoder), decoder: file(spec.decoder), language: language || "", usePunct: 1, useItn: 1 },
        tokens: file(spec.tokens) } };
    case "sensevoice":
      return { featConfig: feat(80), modelConfig: { ...base,
        senseVoice: { model: file(spec.model), language: "auto", useInverseTextNormalization: 1 }, tokens: file(spec.tokens) } };
    case "moonshine":
      return { featConfig: feat(80), modelConfig: { ...base,
        moonshine: { encoder: file(spec.encoder), mergedDecoder: file(spec.mergedDecoder) }, tokens: file(spec.tokens) } };
    case "omnilingual":
      return { featConfig: feat(80), modelConfig: { ...base, omnilingual: { model: file(spec.model) }, tokens: file(spec.tokens) } };
    case "qwen3":
      return { featConfig: feat(128), modelConfig: { ...base,
        qwen3Asr: { convFrontend: file(spec.convFrontend), encoder: file(spec.encoder), decoder: file(spec.decoder), tokenizer: file(spec.tokenizer), maxNewTokens: 512 },
        tokens: "" } };
    default:
      throw new Error("unknown local model kind: " + spec.kind);
  }
};

// A model told its language decodes with the stream's language when it can
// read it; otherwise with its default (Whisper detects, Canary assumes English).
const useLanguage = (language) => {
  if (!configured) return;
  const wanted = language && configured.languages.includes(language) ? language : "";
  if (wanted === configured.language) return;
  recognizer.setConfig(offlineConfig(configured.spec, configured.modelDir, configured.threads, wanted));
  configured.language = wanted;
};

const loadRecognizer = (config) => {
  if (initialized) return;
  initialized = true;
  try {
    const sherpa = loadSherpa(config.runtimeDir);
    const modelDir = config.modelDir;
    const spec = config.spec || DEFAULT_SPEC;
    if (config.recognizer === "offline") {
      recognizer = new sherpa.OfflineRecognizer(offlineConfig(spec, modelDir, config.threads, ""));
      tailSamples = spec.kind === "whisper" ? 9600 : 0;
      if (config.languageByConfig) {
        configured = { spec, modelDir, threads: config.threads, language: "", languages: config.languages || [] };
      }
      offline = {
        partialIntervalMs: config.partialIntervalMs,
        segmentSamples: Math.round(config.segmentMs * 16),
      };
    } else {
      recognizer = new sherpa.OnlineRecognizer({
        featConfig: { sampleRate: 16000, featureDim: spec.featureDim || 128 },
        modelConfig: {
          transducer: { encoder: path.join(modelDir, spec.encoder), decoder: path.join(modelDir, spec.decoder), joiner: path.join(modelDir, spec.joiner) },
          tokens: path.join(modelDir, spec.tokens),
          numThreads: config.threads,
          provider: "cpu",
          debug: 0,
        },
      });
    }
    send({ type: "ready" });
  } catch (error) {
    send({ type: "fatal", message: error && error.message ? error.message : String(error) });
    setImmediate(() => process.exit(70));
  }
};

const pcmToFloat = (value) => {
  const bytes = Buffer.isBuffer(value)
    ? value
    : value && value.type === "Buffer" && Array.isArray(value.data)
      ? Buffer.from(value.data)
      : Buffer.from(value || []);
  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
  const samples = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
  return samples;
};

const decodeReady = (stream) => {
  while (recognizer.isReady(stream)) recognizer.decode(stream);
};

const currentText = (state) => {
  const result = recognizer.getResult(state.stream);
  return joinText(state.committed, result && result.text);
};

// Offline models decode a whole buffer at once. Audio gathers per stream, a
// long take is cut at a quiet spot so one decode stays bounded, and one native
// decode runs at a time, off the event loop, so IPC keeps answering.
const MIN_SAMPLES = 1600; // the model rejects an empty buffer
let queuedDecodes = 0;
let decodeTail = Promise.resolve();

const enqueueDecode = (state, samples) => {
  queuedDecodes += 1;
  const run = decodeTail.then(async () => {
    if (state.closed || samples.length < MIN_SAMPLES) return "";
    // Inside the queue: no other decode runs while the language changes.
    useLanguage(state.language);
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: 16000, samples });
    if (tailSamples) stream.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(tailSamples) });
    const result = await recognizer.decodeAsync(stream);
    return String((result && result.text) || "").trim();
  });
  const settled = () => { queuedDecodes -= 1; };
  decodeTail = run.then(settled, settled);
  return run;
};

const emitPartial = (state) => {
  if (!state.partials || state.closed) return;
  send({ type: "partial", streamId: state.id, text: joinText(state.committed, state.tail) });
};

const buffered = (state) => {
  const samples = new Float32Array(state.length);
  let at = 0;
  for (const chunk of state.chunks) { samples.set(chunk, at); at += chunk.length; }
  return samples;
};

// The middle of the quietest short window in the second half of a segment.
const quietCut = (samples, limit) => {
  const size = Math.max(1, Math.min(3200, limit >> 2));
  let cut = limit;
  let quietest = Infinity;
  for (let start = limit >> 1; start + size <= limit; start += Math.max(1, size >> 1)) {
    let energy = 0;
    for (let i = start; i < start + size; i++) energy += samples[i] * samples[i];
    if (energy <= quietest) {
      quietest = energy;
      cut = start + (size >> 1);
    }
  }
  return cut;
};

// Applied in the decode's own turn, so a later decode of the same stream always
// finds it in place.
const commitSegment = (state, samples) => {
  const applied = enqueueDecode(state, samples).then((text) => {
    state.committed = joinText(state.committed, text);
    state.tail = "";
  });
  state.done = Promise.all([state.done, applied]);
  state.done.catch((error) => { state.error = error; });
};

const decodePartial = (state) => {
  state.partialAt = Date.now();
  // A failed partial is dropped: the segment or final decode reports it.
  enqueueDecode(state, buffered(state)).then((text) => {
    state.tail = text;
    emitPartial(state);
  }, () => {});
};

const offlineOperation = (message) => {
  const { op, streamId } = message;
  if (op === "open") {
    streams.set(streamId, {
      id: streamId, chunks: [], length: 0, committed: "", tail: "", error: null, closed: false,
      partials: message.partials !== false, partialAt: Date.now(), done: Promise.resolve(),
      language: typeof message.language === "string" ? message.language : "",
    });
    return "";
  }
  const state = streams.get(streamId);
  if (op === "cancel") {
    if (state) state.closed = true;
    streams.delete(streamId);
    return "";
  }
  if (!state) throw new Error("local ASR stream is not open");
  if (state.error) throw state.error;
  if (op === "push") {
    const samples = pcmToFloat(message.pcm);
    state.chunks.push(samples);
    state.length += samples.length;
    let cutNow = false;
    while (state.length >= offline.segmentSamples) {
      const all = buffered(state);
      const cut = quietCut(all, offline.segmentSamples);
      state.chunks = [all.slice(cut)];
      state.length -= cut;
      commitSegment(state, all.slice(0, cut));
      cutNow = true;
    }
    // A cut is shown together with the audio after it (queued behind the
    // segment), so live text does not drop the words past the cut meanwhile.
    const due = queuedDecodes === 0 && state.length >= MIN_SAMPLES
      && Date.now() - state.partialAt >= offline.partialIntervalMs;
    if (state.partials && (cutNow || due)) decodePartial(state);
    // Live text travels only as partial events: a reply could overtake a newer one.
    return "";
  }
  if (op === "final") {
    if (state.length) {
      const rest = buffered(state);
      state.chunks = [];
      state.length = 0;
      commitSegment(state, rest);
    }
    return state.done.then(() => state.committed).finally(() => streams.delete(streamId));
  }
  throw new Error("unknown local ASR process operation");
};

process.on("message", (message) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "init") {
    loadRecognizer(message.config || {});
    return;
  }
  const { id, op, streamId } = message;
  Promise.resolve().then(() => {
    if (!recognizer) throw new Error("local ASR recognizer is unavailable");
    if (op === "ping") return "ok";
    if (offline) return offlineOperation(message);
    if (op === "open") {
      const stream = recognizer.createStream();
      if (message.language) stream.setOption("language", message.language);
      streams.set(streamId, { stream, committed: "" });
      return "";
    }
    const state = streams.get(streamId);
    if (!state) throw new Error("local ASR stream is not open");
    if (op === "push") {
      state.stream.acceptWaveform({ sampleRate: 16000, samples: pcmToFloat(message.pcm) });
      decodeReady(state.stream);
      if (recognizer.isEndpoint(state.stream)) {
        const segment = String(recognizer.getResult(state.stream)?.text || "").trim();
        state.committed = joinText(state.committed, segment);
        recognizer.reset(state.stream);
      }
      return currentText(state);
    }
    if (op === "final") {
      // Small zero tail flushes the streaming encoder without adding seconds of
      // artificial buffering. inputFinished then lets sherpa drain deterministically.
      state.stream.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(3200) });
      state.stream.inputFinished();
      decodeReady(state.stream);
      const text = currentText(state);
      streams.delete(streamId);
      return text;
    }
    if (op === "cancel") {
      streams.delete(streamId);
      return "";
    }
    throw new Error("unknown local ASR process operation");
  }).then(
    (value) => reply(id, true, value),
    (error) => reply(id, false, error && error.message ? error.message : String(error)),
  );
});

process.on("disconnect", () => process.exit(0));
`;

interface PendingRpc {
  resolve(value: string): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface LocalNemotronOptions {
  modelDir: string;
  /** Verified package-owned sherpa runtime root. Production always supplies it. */
  runtimeDir?: string;
  threads?: number;
  idleMs?: number;
  /** Native addon/model initialization deadline. */
  startupTimeoutMs?: number;
  /** Per-operation deadline. A wedged native decoder is killed and restarted. */
  rpcTimeoutMs?: number;
  /** Fail fast after this many unexpected process failures inside crashWindowMs. */
  maxCrashes?: number;
  crashWindowMs?: number;
  /** Test seam for crash-window accounting. */
  now?: () => number;
  /** Test seam. Production always spawns a separate Node process with IPC. */
  processFactory?: (source: string) => ChildProcess;
}

export interface LocalSttOptions extends LocalNemotronOptions {
  /** Catalog entry of the files in `modelDir`; it decides engine and loader.
   *  Without `engine` the Parakeet/Nemotron transducer layout is assumed. */
  model: Pick<LocalModelDescriptor, "provider" | "recognizer">
    & Partial<Pick<LocalModelDescriptor, "engine" | "languages" | "partials" | "maxSegmentMs" | "label">>;
  /** Offline models: shortest gap between two partial decodes of one stream. */
  partialIntervalMs?: number;
  /** Offline models: longest stretch of audio given to one decode. */
  segmentMs?: number;
}

export interface LocalNemotronAdapter extends SttAdapter {
  /** Liveness probe against the isolated recognizer process. */
  health(): Promise<boolean>;
  /** Immediately terminate native process state; used on package disable/reload. */
  dispose(): void;
}

const languageOption = (language?: string): string | undefined => {
  const value = language?.trim();
  if (!value || value.toLowerCase() === "auto") return undefined;
  return value.toLowerCase().split(/[-_]/, 1)[0];
};

export function createLocalNemotronSttAdapter(options: LocalNemotronOptions): LocalNemotronAdapter {
  return createLocalSttAdapter({ ...options, model: { provider: "local-nemotron", recognizer: "streaming" } });
}

export function createLocalSttAdapter(options: LocalSttOptions): LocalNemotronAdapter {
  const offline = options.model.recognizer === "offline";
  const engine = options.model.provider;
  const spec = options.model.engine;
  const family = options.model.label?.split(" · ")[0] ?? (engine === "local-parakeet" ? "Parakeet" : "Nemotron");
  const languageByConfig = offline && !!spec && LANGUAGE_BY_CONFIG.has(spec.kind);
  // A model without live text decodes only what the person said, once.
  const livePartials = options.model.partials !== false;
  const partialIntervalMs = Math.max(0, options.partialIntervalMs ?? 1_200);
  const segmentMs = Math.max(200, Math.min(options.segmentMs ?? 20_000, options.model.maxSegmentMs ?? Infinity));
  const threads = Math.max(1, Math.min(8, options.threads ?? 2));
  const idleMs = Math.max(5_000, options.idleMs ?? 60_000);
  const startupTimeoutMs = Math.max(10, options.startupTimeoutMs ?? (offline ? 30_000 : 10_000));
  const rpcTimeoutMs = Math.max(100, options.rpcTimeoutMs ?? 15_000);
  const maxCrashes = Math.max(1, options.maxCrashes ?? 3);
  const crashWindowMs = Math.max(1_000, options.crashWindowMs ?? 60_000);
  const now = options.now ?? Date.now;
  const processFactory = options.processFactory ?? ((source: string) => spawn(process.execPath, ["-e", source], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
    // In the Desktop app process.execPath is Electron, which runs -e only in Node mode.
    env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" } : process.env,
  }));
  let child: ChildProcess | null = null;
  let ready: Promise<void> | null = null;
  let readyResolve: (() => void) | null = null;
  let readyReject: ((error: Error) => void) | null = null;
  let requestId = 0;
  let activeStreams = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const pending = new Map<number, PendingRpc>();
  const crashTimes: number[] = [];
  const countedFailures = new WeakSet<object>();
  /** Offline streams: where unsolicited partial text goes, and the audio each
   *  open stream holds (a final decode may have to wait for all of it). */
  const partialSinks = new Map<string, (text: string) => void>();
  const heldAudioMs = new Map<string, number>();

  const pruneCrashes = (): void => {
    const floor = now() - crashWindowMs;
    while (crashTimes.length && crashTimes[0]! <= floor) crashTimes.shift();
  };

  const recordCrash = (target: ChildProcess): void => {
    if (countedFailures.has(target as unknown as object)) return;
    countedFailures.add(target as unknown as object);
    pruneCrashes();
    crashTimes.push(now());
  };

  const crashBudgetError = (): DictationError | null => {
    pruneCrashes();
    return crashTimes.length >= maxCrashes
      ? new DictationError(
          "worker_crashed",
          `Local ASR process entered a crash loop (${crashTimes.length} failures within ${Math.round(crashWindowMs / 1000)}s); retry after the crash window or reinstall the runtime/model`,
        )
      : null;
  };

  const clearTimers = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    if (startupTimer) clearTimeout(startupTimer);
    idleTimer = null;
    startupTimer = null;
  };

  const rejectAll = (error: Error): void => {
    for (const rpc of pending.values()) {
      clearTimeout(rpc.timer);
      rpc.reject(error);
    }
    pending.clear();
    readyReject?.(error);
    readyResolve = null;
    readyReject = null;
  };

  const resetProcess = (error?: Error): void => {
    clearTimers();
    if (error) rejectAll(error);
    child = null;
    ready = null;
    readyResolve = null;
    readyReject = null;
  };

  const failProcess = (target: ChildProcess, error: Error): void => {
    if (child !== target) return;
    recordCrash(target);
    activeStreams = 0;
    resetProcess(error);
  };

  const terminateProcess = (reason: Error): void => {
    clearTimers();
    const current = child;
    rejectAll(reason);
    resetProcess();
    activeStreams = 0;
    try { current?.disconnect?.(); } catch { /* already disconnected */ }
    try { current?.kill(); } catch { /* already exited */ }
  };

  const scheduleIdleShutdown = (): void => {
    if (disposed || activeStreams !== 0 || !child) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      const current = child;
      // Reset first so the clean process exit never consumes crash-loop budget.
      resetProcess();
      try { current?.disconnect?.(); } catch { /* already disconnected */ }
      try { current?.kill(); } catch { /* already exited */ }
    }, idleMs);
    idleTimer.unref?.();
  };

  const ensureProcess = (): Promise<void> => {
    if (disposed) return Promise.reject(new DictationError("session_expired", "Local ASR adapter was disposed"));
    if (ready) return ready;
    const budgetFailure = crashBudgetError();
    if (budgetFailure) return Promise.reject(budgetFailure);
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    ready = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    const next = processFactory(PROCESS_SOURCE);
    child = next;
    startupTimer = setTimeout(() => {
      if (child !== next || !readyReject) return;
      const failure = new DictationError(
        "worker_crashed",
        `Local ${family} process did not become ready within ${startupTimeoutMs} ms`,
      );
      failProcess(next, failure);
      try { next.kill(); } catch { /* already exited */ }
    }, startupTimeoutMs);
    startupTimer.unref?.();

    next.on("message", (message: unknown) => {
      const data = message as { type?: string; id?: number; ok?: boolean; value?: string; error?: string; message?: string };
      if (data.type === "ready") {
        if (child !== next) return;
        if (startupTimer) clearTimeout(startupTimer);
        startupTimer = null;
        readyResolve?.();
        readyResolve = null;
        readyReject = null;
        return;
      }
      if (data.type === "fatal") {
        const failure = new DictationError(
          "provider_unavailable",
          `Local ${family} runtime failed to initialize: ${data.message ?? "unknown process error"}`,
        );
        failProcess(next, failure);
        try { next.kill(); } catch { /* already exited */ }
        return;
      }
      if (data.type === "partial") {
        const event = message as { streamId: string; text: string };
        if (child === next) partialSinks.get(event.streamId)?.(event.text);
        return;
      }
      if (typeof data.id !== "number") return;
      const rpc = pending.get(data.id);
      if (!rpc) return;
      pending.delete(data.id);
      clearTimeout(rpc.timer);
      if (data.ok) rpc.resolve(data.value ?? "");
      else rpc.reject(new DictationError("worker_crashed", data.error ?? "Local ASR process request failed"));
    });
    next.once("error", (error) => {
      failProcess(next, new DictationError("worker_crashed", `Local ASR process failed: ${error.message}`, { cause: error }));
    });
    next.once("exit", (code, signal) => {
      if (child !== next) return;
      failProcess(next, new DictationError(
        "worker_crashed",
        `Local ASR process exited unexpectedly${signal ? ` on ${signal}` : ` with code ${code}`}`,
      ));
    });
    try {
      next.send?.({
        type: "init",
        config: {
          modelDir: options.modelDir,
          ...(options.runtimeDir ? { runtimeDir: options.runtimeDir } : {}),
          threads,
          ...(spec ? { spec } : {}),
          ...(offline ? { recognizer: "offline", partialIntervalMs, segmentMs } : {}),
          ...(languageByConfig ? {
            languageByConfig: true,
            languages: (options.model.languages ?? []).map((tag) => languageOption(tag)).filter(Boolean),
          } : {}),
        },
      });
    } catch (error) {
      const failure = normalizeDictationError(error, "worker_crashed");
      failProcess(next, failure);
      try { next.kill(); } catch { /* already exited */ }
    }
    return ready;
  };

  const rpc = async (
    op: string,
    streamId: string,
    extra: Record<string, unknown> = {},
    deadlineMs = rpcTimeoutMs,
  ): Promise<string> => {
    await ensureProcess();
    const current = child;
    if (!current?.connected) throw new DictationError("worker_crashed", "Local ASR process is unavailable");
    const id = ++requestId;
    let timer!: ReturnType<typeof setTimeout>;
    const result = new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => {
        const entry = pending.get(id);
        if (!entry || child !== current) return;
        pending.delete(id);
        const failure = new DictationError("worker_crashed", `Local ASR ${op} timed out after ${deadlineMs} ms`);
        entry.reject(failure);
        failProcess(current, failure);
        try { current.kill(); } catch { /* already exited */ }
      }, deadlineMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
    });
    try {
      const message = op === "push" && extra.pcm instanceof Uint8Array
        ? { id, op, streamId, ...extra, pcm: Buffer.from(extra.pcm.buffer, extra.pcm.byteOffset, extra.pcm.byteLength) }
        : { id, op, streamId, ...extra };
      current.send(message, (error) => {
        if (!error) return;
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        clearTimeout(entry.timer);
        const failure = new DictationError("worker_crashed", `Local ASR IPC failed: ${error.message}`, { cause: error });
        entry.reject(failure);
        failProcess(current, failure);
        try { current.kill(); } catch { /* already exited */ }
      });
    } catch (error) {
      const entry = pending.get(id);
      if (entry) {
        pending.delete(id);
        clearTimeout(entry.timer);
      }
      const failure = normalizeDictationError(error, "worker_crashed");
      failProcess(current, failure);
      try { current.kill(); } catch { /* already exited */ }
      throw failure;
    }
    return result;
  };

  const checkFormat = (format: DictationFormat): void => {
    if (disposed) throw new DictationError("session_expired", "Local ASR adapter was disposed");
    if (format.encoding !== "pcm_s16le" || format.sampleRate !== 16_000 || format.channels !== 1) {
      throw new DictationError("audio_format_error", `Local ${family} requires mono PCM16 at 16 kHz`);
    }
  };

  const openStream = (
    { format, language }: { format: DictationFormat; language?: string },
    partials: boolean,
  ): SttStream => {
    checkFormat(format);
    const streamId = randomUUID();
    let latest = "";
    let closed = false;
    activeStreams += 1;
    if (offline) partialSinks.set(streamId, (text) => { latest = text; });
    const close = (): void => {
      if (closed) return;
      closed = true;
      partialSinks.delete(streamId);
      heldAudioMs.delete(streamId);
      activeStreams = Math.max(0, activeStreams - 1);
      scheduleIdleShutdown();
    };
    // Most offline models detect the language themselves; those told it get
    // the stream's language with the stream.
    const hint = languageOption(language);
    const open = rpc("open", streamId, offline
      ? { partials: partials && livePartials, ...(languageByConfig && hint ? { language: hint } : {}) }
      : { language: hint }).catch((error) => {
      close();
      throw error;
    });
    return {
      async push(pcm) {
        await open;
        if (closed) throw new DictationError("session_expired", "Local dictation stream is closed");
        if (offline) {
          const heldMs = (heldAudioMs.get(streamId) ?? 0) + pcm.byteLength / 32;
          if (heldMs > DICTATION_RECORDING_LIMITS.maxDurationMs) {
            throw new DictationError("audio_format_error", "Recording is longer than the dictation limit");
          }
          heldAudioMs.set(streamId, heldMs);
        }
        const text = await rpc("push", streamId, { pcm });
        if (!offline) latest = text;
      },
      partial: () => latest,
      async finalize() {
        await open;
        if (closed) return latest;
        try {
          // An offline final may wait for every queued decode, so its deadline
          // grows with the audio the open streams hold (a large model on a
          // modest computer decodes slower than real time).
          let queuedMs = 0;
          for (const ms of heldAudioMs.values()) queuedMs += ms;
          latest = await rpc("final", streamId, {}, rpcTimeoutMs + Math.ceil(queuedMs * 3));
          return latest;
        } finally {
          close();
        }
      },
      async cancel() {
        try {
          await open;
          if (!closed) await rpc("cancel", streamId);
        } catch {
          // Cancellation is best effort; process crash/disposal is already surfaced to the active request.
        } finally {
          close();
        }
      },
    };
  };

  /** A finished recording: the same buffered decode without partial passes. */
  const transcribe: NonNullable<SttAdapter["transcribe"]> = async (input) => {
    input.signal?.throwIfAborted();
    const stream = openStream(input, false);
    const cancel = () => { void stream.cancel?.(); };
    input.signal?.addEventListener("abort", cancel, { once: true });
    try {
      for (let at = 0; at < input.audio.byteLength; at += 32_000) {
        input.signal?.throwIfAborted();
        await stream.push(input.audio.subarray(at, Math.min(at + 32_000, input.audio.byteLength)));
      }
      input.signal?.throwIfAborted();
      const text = await stream.finalize();
      input.signal?.throwIfAborted();
      return text;
    } catch (error) {
      void stream.cancel?.();
      input.signal?.throwIfAborted();
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", cancel);
    }
  };

  return {
    engine,
    ...(offline ? { transcribe } : {}),
    async health() {
      try {
        return await rpc("ping", "__health__") === "ok";
      } catch {
        return false;
      }
    },
    createStream: (opts) => openStream(opts, true),
    dispose() {
      if (disposed) return;
      disposed = true;
      partialSinks.clear();
      heldAudioMs.clear();
      terminateProcess(new DictationError("session_expired", "Local ASR adapter was disposed"));
    },
  };
}
