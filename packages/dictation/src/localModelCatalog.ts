export type LocalModelState = "missing" | "downloading" | "installed" | "failed";
export type LocalModelPreset = "ultra" | "fast" | "balanced" | "accurate";

/** How the recognizer process builds a model from its unpacked files. Every
 *  name is a file (or, for `tokenizer`, a directory) inside the archive's one
 *  top directory; the download keeps exactly these and drops the rest
 *  (full-precision copies, test clips). */
export type LocalRecognizerSpec =
  | { kind: "transducer"; encoder: string; decoder: string; joiner: string; tokens: string; featureDim: 80 | 128 }
  | { kind: "whisper"; encoder: string; decoder: string; tokens: string }
  | { kind: "canary"; encoder: string; decoder: string; tokens: string }
  | { kind: "sensevoice"; model: string; tokens: string }
  | { kind: "moonshine"; encoder: string; mergedDecoder: string; tokens: string }
  | { kind: "omnilingual"; model: string; tokens: string }
  | { kind: "qwen3"; convFrontend: string; encoder: string; decoder: string; tokenizer: string }
  | { kind: "cohere"; encoder: string; decoder: string; tokens: string; keep?: readonly string[] };

/** Models told the take's language through the runtime's `setConfig`, which
 *  only Whisper (it guesses wrong on short takes) and Canary (it must be told)
 *  implement. The rest find the language themselves or know only one. */
export const LANGUAGE_BY_CONFIG: ReadonlySet<LocalRecognizerSpec["kind"]> = new Set(["whisper", "canary"]);

export interface LocalModelDescriptor {
  id: string;
  label: string;
  /** The historical provider ids now name the two ways a local model runs:
   *  `local-nemotron` streams, `local-parakeet` decodes buffered audio. The
   *  recognizer kind decides it, never the model's vendor. */
  provider: "local-nemotron" | "local-parakeet";
  languages: readonly string[];
  streaming: boolean;
  /** How the recognizer process loads the files: a streaming model decodes
   *  chunks as they arrive, an offline one decodes buffered audio. */
  recognizer: "streaming" | "offline";
  /** The files and loader. */
  engine: LocalRecognizerSpec;
  /** Offline models: live text by decoding the take so far again. Off for a
   *  model too slow on modest hardware to keep up; its text comes at the end. */
  partials?: boolean;
  /** Offline models: the longest stretch of audio one decode may take
   *  (Moonshine fails past its context; Whisper reads at most 30 s). */
  maxSegmentMs?: number;
  /** Upstream streaming chunk/latency preset, not an end-to-end benchmark.
   *  Absent for offline models. */
  latencyMs?: number;
  preset?: LocalModelPreset;
  archiveUrl: string;
  archiveBytes: number;
  sha256: string;
}

export interface LocalModelStatus extends Omit<LocalModelDescriptor, "archiveUrl" | "sha256" | "engine"> {
  /** Echoed from the catalog; a browser never needs it. */
  engine?: LocalRecognizerSpec;
  state: LocalModelState;
  downloadedBytes: number;
  totalBytes: number;
  /** Bytes the installed files take on disk. */
  diskBytes?: number;
  path?: string;
  error?: string;
}

const RELEASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";

/** The files a model needs; everything else in its archive is dropped.
 *  `keep` names files the loader finds by itself (an ONNX weight file stored
 *  beside its graph). */
export function localModelFiles(spec: LocalRecognizerSpec): string[] {
  const { kind: _kind, ...rest } = spec as LocalRecognizerSpec & { featureDim?: number; keep?: readonly string[] };
  const named = Object.entries(rest)
    .filter(([key, value]) => key !== "featureDim" && key !== "keep" && typeof value === "string")
    .map(([, value]) => value as string);
  return [...named, ...((rest as { keep?: readonly string[] }).keep ?? [])];
}

const NEMOTRON_LANGUAGES = [
  "ar", "de", "en", "es", "fr", "hi", "it", "ja", "ko", "nl",
  "pl", "pt", "ru", "sv", "tr", "uk-UA", "vi", "zh",
] as const;

const NEMO_TRANSDUCER: LocalRecognizerSpec = {
  kind: "transducer",
  encoder: "encoder.int8.onnx",
  decoder: "decoder.int8.onnx",
  joiner: "joiner.int8.onnx",
  tokens: "tokens.txt",
  featureDim: 128,
};

const nemotron = (
  latencyMs: 80 | 160 | 560 | 1120,
  preset: LocalModelPreset,
  label: string,
  archiveBytes: number,
  sha256: string,
): LocalModelDescriptor => ({
  id: `nemotron-3.5-streaming-0.6b-${latencyMs}ms`,
  label: `${label} · Nemotron 3.5 Streaming 0.6B · ${latencyMs} ms · int8`,
  provider: "local-nemotron",
  languages: NEMOTRON_LANGUAGES,
  streaming: true,
  recognizer: "streaming",
  engine: NEMO_TRANSDUCER,
  latencyMs,
  preset,
  archiveUrl: `${RELEASE}/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-${latencyMs}ms-int8-2026-06-11.tar.bz2`,
  archiveBytes,
  sha256,
});

const NEMOTRON_MODELS: readonly LocalModelDescriptor[] = [
  nemotron(80, "ultra", "Ultra", 475_274_007, "fb170128c496db33a1fb9f5f9f823257f42f911224ee218bb429f3c2eaf90a8d"),
  nemotron(160, "fast", "Fast", 475_273_363, "a81909a1780d84cff16d73c15e13e67d9d81d8839faf14870d507d8499f7a61a"),
  nemotron(560, "balanced", "Balanced", 475_271_763, "c6bf5e0df765f9d5b43bc9e0536d4b4b3e7d40bdf5ecf13e45f134c51c05ae3a"),
  nemotron(1120, "accurate", "Accurate", 475_276_334, "adbdd5e9fef87300c37cebfcfc4f1ebe56845c860c8a760af0a1dd65ce9beed3"),
] as const;

/** The languages NVIDIA publishes for Parakeet TDT 0.6b v3. */
export const PARAKEET_LANGUAGES = [
  "bg", "cs", "da", "de", "el", "en", "es", "et", "fi", "fr", "hr", "hu", "it",
  "lt", "lv", "mt", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sv", "uk-UA",
] as const;

/** The 99 languages OpenAI lists for Whisper (`whisper/tokenizer.py`), as
 *  primary subtags; Javanese is `jv` here and `jw` to the model. */
export const WHISPER_LANGUAGES = [
  "af", "am", "ar", "as", "az", "ba", "be", "bg", "bn", "bo", "br", "bs", "ca", "cs", "cy", "da", "de", "el",
  "en", "es", "et", "eu", "fa", "fi", "fo", "fr", "gl", "gu", "ha", "haw", "he", "hi", "hr", "ht", "hu", "hy",
  "id", "is", "it", "ja", "jv", "ka", "kk", "km", "kn", "ko", "la", "lb", "ln", "lo", "lt", "lv", "mg", "mi",
  "mk", "ml", "mn", "mr", "ms", "mt", "my", "ne", "nl", "nn", "no", "oc", "pa", "pl", "ps", "pt", "ro", "ru",
  "sa", "sd", "si", "sk", "sl", "sn", "so", "sq", "sr", "su", "sv", "sw", "ta", "te", "tg", "th", "tk", "tl",
  "tr", "tt", "uk", "ur", "uz", "vi", "yi", "yo", "zh",
] as const;

export const DEFAULT_PARAKEET_MODEL_ID = "parakeet-tdt-0.6b-v3-int8";

/** Moonshine v2 returned nothing for 10 s of speech and read 8 s whole (its
 *  decoder context ends between), so its takes are cut at 8 s. */
const MOONSHINE_SEGMENT_MS = 8_000;

const offline = (
  model: Omit<LocalModelDescriptor, "provider" | "streaming" | "recognizer" | "archiveUrl"> & { archive: string },
): LocalModelDescriptor => {
  const { archive, ...rest } = model;
  return {
    ...rest,
    provider: "local-parakeet",
    streaming: false,
    recognizer: "offline",
    archiveUrl: `${RELEASE}/${archive}`,
  };
};

const whisper = (size: string, label: string, archiveBytes: number, sha256: string, partials: boolean): LocalModelDescriptor => offline({
  id: `whisper-${size}`,
  label,
  languages: WHISPER_LANGUAGES,
  engine: { kind: "whisper", encoder: `${size}-encoder.int8.onnx`, decoder: `${size}-decoder.int8.onnx`, tokens: `${size}-tokens.txt` },
  partials,
  maxSegmentMs: 28_000,
  archive: `sherpa-onnx-whisper-${size}.tar.bz2`,
  archiveBytes,
  sha256,
});

/** Offline models. Each archive was downloaded, verified, loaded in the pinned
 *  runtime and run over the same clips on the reference host before it was
 *  listed here (sizes and digests are those downloads). */
const OFFLINE_MODELS: readonly LocalModelDescriptor[] = [
  offline({
    id: DEFAULT_PARAKEET_MODEL_ID,
    label: "Parakeet TDT 0.6B v3 · int8",
    languages: PARAKEET_LANGUAGES,
    engine: NEMO_TRANSDUCER,
    archive: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2",
    archiveBytes: 487_211_443,
    sha256: "1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9",
  }),
  // Text as you speak: decoding the take again stays well under real time.
  whisper("tiny", "Whisper Tiny", 116_204_861, "c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1", true),
  whisper("base", "Whisper Base", 207_557_382, "911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de", true),
  // Text at the end: 0.6–0.9 (small) and 1.2–1.6 (turbo) of real time on the
  // reference host, too slow to decode the take again while it grows.
  whisper("small", "Whisper Small", 639_387_718, "486a46afbb7ba798507190ffe02fea2dd726049af212e774537efac6afb210a6", false),
  whisper("turbo", "Whisper Turbo", 563_790_207, "b11acbbcd660b44a8e0df33724feb5aaa709cf65668f2823d59f656312544f22", false),
  offline({
    id: "parakeet-tdt-0.6b-v2-int8",
    label: "Parakeet TDT 0.6B v2 · English · int8",
    languages: ["en"],
    engine: NEMO_TRANSDUCER,
    archive: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2",
    archiveBytes: 482_440_461,
    sha256: "6fc4426b54aa549a0019b8a75b8dea59164e71790a37ac56a045ad57f915f714",
  }),
  offline({
    id: "canary-180m-flash-int8",
    label: "Canary 180M Flash · int8",
    languages: ["en", "de", "es", "fr"],
    engine: { kind: "canary", encoder: "encoder.int8.onnx", decoder: "decoder.int8.onnx", tokens: "tokens.txt" },
    archive: "sherpa-onnx-nemo-canary-180m-flash-en-es-de-fr-int8.tar.bz2",
    archiveBytes: 153_692_328,
    sha256: "7a38ed8b13f014ad632b09ff8d22e0c6f1359dd046af9235d281dfae841b9ab9",
  }),
  offline({
    id: "sense-voice-small-int8",
    label: "SenseVoice Small · int8",
    languages: ["zh", "yue", "ja", "ko", "en"],
    engine: { kind: "sensevoice", model: "model.int8.onnx", tokens: "tokens.txt" },
    archive: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
    archiveBytes: 165_783_878,
    sha256: "7305f7905bfcf77fa0b39388a313f3da35c68d971661a65475b56fb2162c8e63",
  }),
  offline({
    id: "moonshine-base-uk",
    label: "Moonshine Base · Ukrainian",
    languages: ["uk"],
    engine: { kind: "moonshine", encoder: "encoder_model.ort", mergedDecoder: "decoder_model_merged.ort", tokens: "tokens.txt" },
    maxSegmentMs: MOONSHINE_SEGMENT_MS,
    archive: "sherpa-onnx-moonshine-base-uk-quantized-2026-02-27.tar.bz2",
    archiveBytes: 111_037_143,
    sha256: "d8489b159afabf4cfb734002ae8a5361781ff8a381fa18d284d32d1eeb1c0376",
  }),
  offline({
    id: "moonshine-tiny-en",
    label: "Moonshine Tiny · English",
    languages: ["en"],
    engine: { kind: "moonshine", encoder: "encoder_model.ort", mergedDecoder: "decoder_model_merged.ort", tokens: "tokens.txt" },
    maxSegmentMs: MOONSHINE_SEGMENT_MS,
    archive: "sherpa-onnx-moonshine-tiny-en-quantized-2026-02-27.tar.bz2",
    archiveBytes: 29_858_559,
    sha256: "9ec31b342d8fa3240c3b81b8f82e1cf7e3ac467c93ca5a999b741d5887164f8d",
  }),
  offline({
    id: "omnilingual-1b-ctc-v2-int8",
    label: "Omnilingual ASR 1B · CTC v2 · int8",
    // Over 1,600 languages; Polyth names it a broad multilingual model.
    languages: ["*"],
    engine: { kind: "omnilingual", model: "model.int8.onnx", tokens: "tokens.txt" },
    // 0.5–0.8 of real time on the reference host: text at the end. Chosen over
    // the 300M model, which misheard the same Ukrainian and English clips.
    partials: false,
    archive: "sherpa-onnx-omnilingual-asr-1600-languages-1B-ctc-v2-int8-2026-02-05.tar.bz2",
    archiveBytes: 787_296_506,
    sha256: "f4deae6e6cbf4ca785b89eaa3836156581208bf977ea2e6d7ae84d7efcfc3a40",
  }),
];

/** Balanced multilingual preset until comparative end-to-end benchmarks justify another default. */
export const DEFAULT_LOCAL_MODEL_ID = "nemotron-3.5-streaming-0.6b-560ms";

const MODELS: readonly LocalModelDescriptor[] = [...NEMOTRON_MODELS, ...OFFLINE_MODELS];

export const localModelCatalog = (): readonly LocalModelDescriptor[] => MODELS;

/** The model a local provider runs for a saved `localModel`. Both local
 *  providers share that one preference, so an unset value or the other
 *  family's id resolves to this provider's default; an unknown id resolves to
 *  nothing. The result always belongs to `provider`. */
export function localModelFor(
  provider: LocalModelDescriptor["provider"],
  requested?: string,
): LocalModelDescriptor | undefined {
  const named = requested ? MODELS.find((model) => model.id === requested) : undefined;
  if (requested && !named) return undefined;
  if (named?.provider === provider) return named;
  const fallback = provider === "local-parakeet" ? DEFAULT_PARAKEET_MODEL_ID : DEFAULT_LOCAL_MODEL_ID;
  return MODELS.find((model) => model.id === fallback);
}
