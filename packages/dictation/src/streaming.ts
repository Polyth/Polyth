// Server-authoritative dictation. The service owns audio session state,
// bounded reordering, duplicate suppression, acks, limits and idempotent
// finalization for two kinds of session: "stream" feeds the provider while the
// person speaks; "batch" collects one finished recording and transcribes it on
// finalize. Raw audio is never stored outside the live session.
import { DictationError, normalizeDictationContext, type DictationContext } from "./providers.ts";
import {
  decodeDictationAudioFrame,
  isDictationAudioFrame,
  type DictationAudioFrame,
} from "./wire.ts";

const randomUUID = (): string => globalThis.crypto.randomUUID();

export interface DictationFormat {
  encoding: "pcm_s16le";
  sampleRate: number;
  channels: number;
}

export const DICTATION_FORMAT: DictationFormat = { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 };

/** "stream": audio reaches the provider while the person speaks, with
 *  partial text. "batch": a finished recording, uploaded in chunks and
 *  transcribed once on finalize. */
export type DictationSessionMode = "stream" | "batch";

/** Recording limits shared by the browser recorder and the server. A
 *  recording is uploaded in `chunkBytes` pieces so every request stays small
 *  enough for a paired phone's body limit and a failed piece is resent alone.
 *  The provider never sees more than `segmentMs` at once (see
 *  `splitRecording`), so the duration cap only bounds memory: it is set far
 *  past any dictation so the person never meets it. */
export const DICTATION_RECORDING_LIMITS = {
  /** 60 minutes of 16 kHz mono PCM16 is 115.2 MB. */
  maxDurationMs: 60 * 60_000,
  /** PCM bytes per upload request (16 s of audio); base64 adds a third. */
  chunkBytes: 512 * 1024,
  /** Longest piece sent in one provider request (1.9 MB as WAV). Whisper
   *  drops whole sentences from long uploads: live on Groq 2026-12-05, an
   *  11.8-min Ukrainian take gave 808 words as one upload, 696 in 5-min
   *  pieces and 856 in 1-min pieces, the last holding every sentence the
   *  others had. */
  segmentMs: 60_000,
} as const;

/** A rate-limited piece is asked again at most this many times in all, after
 *  the provider's Retry-After (or this pause times the attempt without one),
 *  never waiting longer than these bounds. */
const RATE_LIMIT_ATTEMPTS = 4;
const RATE_LIMIT_PAUSE_MS = 3_000;
const RATE_LIMIT_MAX_PAUSE_MS = 30_000;
const RATE_LIMIT_MAX_WAIT_MS = 90_000;

/** How far either side of a planned cut `splitRecording` looks for a pause. */
const CUT_SEARCH_MS = 15_000;
/** Loudness is compared over windows this long when choosing a cut. */
const CUT_WINDOW_MS = 100;

/** Split PCM16 audio into pieces no longer than `segmentMs`, as views into
 *  `audio` (no copies). Pieces are of near-equal length, so a recording just
 *  past the limit never leaves a second-long tail, and each cut falls in the
 *  quietest window near its planned point, a pause rather than a word. */
export function splitRecording(input: Uint8Array, format: DictationFormat, segmentMs: number = DICTATION_RECORDING_LIMITS.segmentMs): Uint8Array[] {
  // An Int16Array view needs an even offset; a misaligned view is copied once.
  const audio = input.byteOffset % 2 === 0 ? input : input.slice();
  const frame = format.channels * 2;
  const bytesPerMs = (format.sampleRate * frame) / 1000;
  const limit = Math.max(frame, Math.floor((segmentMs * bytesPerMs) / frame) * frame);
  if (audio.byteLength <= limit) return [input];
  const count = Math.ceil(audio.byteLength / limit);
  const window = Math.max(frame, Math.round((CUT_WINDOW_MS * bytesPerMs) / frame) * frame);
  const search = Math.round((Math.min(CUT_SEARCH_MS, segmentMs / 4) * bytesPerMs) / frame) * frame;
  const samples = new Int16Array(audio.buffer, audio.byteOffset, audio.byteLength >> 1);
  const loudness = (from: number): number => {
    let sum = 0;
    for (let i = from >> 1, end = (from + window) >> 1; i < end; i++) sum += samples[i]! * samples[i]!;
    return sum;
  };
  const pieces: Uint8Array[] = [];
  let start = 0;
  for (let k = 1; k < count; k++) {
    const planned = Math.round((audio.byteLength * k) / count / frame) * frame;
    // A cut stays within `limit` of the last one and leaves the rest no
    // longer than the pieces still to come can carry.
    const low = Math.max(start + frame, planned - search, audio.byteLength - limit * (count - k));
    const high = Math.min(start + limit, planned + search, audio.byteLength - frame) - window;
    let cut = Math.min(start + limit, Math.max(low, planned));
    let quietest = Infinity;
    let distance = Infinity;
    for (let at = low; at <= high; at += window) {
      const level = loudness(at);
      const middle = at + (window >> 1) - ((window >> 1) % frame);
      // Equally quiet windows (steady noise, digital silence) keep the
      // pieces even: the one nearest the planned cut wins.
      if (level < quietest || (level === quietest && Math.abs(middle - planned) < distance)) {
        quietest = level;
        distance = Math.abs(middle - planned);
        cut = middle;
      }
    }
    pieces.push(audio.subarray(start, cut));
    start = cut;
  }
  pieces.push(audio.subarray(start));
  return pieces;
}

export interface DictationTimingDto {
  startedAt: number;
  /** Provider stream became usable, observed by the first successful PCM write. */
  connectMs?: number;
  /** First contiguous PCM chunk accepted by the provider. */
  firstAudioMs?: number;
  /** First non-empty transcript revision observed by Polyth. */
  firstPartialMs?: number;
  finalMs?: number;
}

export interface DictationMetricsDto {
  /** Selected route, e.g. "elevenlabs", "local-nemotron" or "local-nemotron->deepgram". */
  provider: string;
  audioBytes: number;
  audioDurationMs: number;
  acceptedFrames: number;
  duplicateFrames: number;
  reorderedFrames: number;
  providerErrors: number;
}

export interface DictationSessionDto {
  id: string;
  sessionId?: string;
  mode: DictationSessionMode;
  status: "starting" | "recording" | "finalizing" | "done" | "failed";
  format: DictationFormat;
  acknowledgedSeq: number;
  transcript: string;
  timing: DictationTimingDto;
  metrics: DictationMetricsDto;
}

export interface SttStream {
  push(pcm: Uint8Array): void | Promise<void>;
  partial?(): string;
  finalize(): Promise<string>;
  cancel?(): void | Promise<void>;
}

export interface SttTranscribeInput {
  /** The whole recording as PCM in `format`. */
  audio: Uint8Array;
  format: DictationFormat;
  language?: string;
  context?: DictationContext;
  signal?: AbortSignal;
}

export interface SttAdapter {
  engine: string;
  /** True for an engine that only hears a finished recording: it shows no
   *  words while the person speaks. */
  batchOnly?: boolean;
  createStream(opts: { format: DictationFormat; language?: string; context?: DictationContext }): SttStream;
  /** Transcribe a finished recording in one provider request. An adapter
   *  without it still serves recordings: `transcribeRecording` feeds the audio
   *  through its stream. */
  transcribe?(input: SttTranscribeInput): Promise<string>;
}

/** PCM per stream write when a recording is fed through a live stream. */
const FEED_MS = 100;

/** Transcribe a finished recording with any adapter: its batch call when it
 *  has one, otherwise its live stream (all audio pushed, then finalize). */
export async function transcribeRecording(adapter: SttAdapter, input: SttTranscribeInput): Promise<string> {
  input.signal?.throwIfAborted();
  if (adapter.transcribe) return adapter.transcribe(input);
  const stream = adapter.createStream({
    format: input.format,
    ...(input.language ? { language: input.language } : {}),
    ...(input.context ? { context: input.context } : {}),
  });
  const cancel = () => { void stream.cancel?.(); };
  input.signal?.addEventListener("abort", cancel, { once: true });
  try {
    const frame = input.format.channels * 2;
    const step = Math.max(frame, Math.round(input.format.sampleRate * FEED_MS / 1000) * frame);
    for (let at = 0; at < input.audio.byteLength; at += step) {
      input.signal?.throwIfAborted();
      await stream.push(input.audio.subarray(at, Math.min(at + step, input.audio.byteLength)));
    }
    input.signal?.throwIfAborted();
    return await stream.finalize();
  } catch (error) {
    void stream.cancel?.();
    throw error;
  } finally {
    input.signal?.removeEventListener("abort", cancel);
  }
}

export interface DictationChunkResult {
  ack: number;
  duplicate: boolean;
  buffered?: boolean;
  transcript?: { revision: number; text: string; final: boolean };
}

export interface DictationServiceOptions {
  adapter?: SttAdapter | null | (() => SttAdapter | null);
  unavailableReason?: string;
  /** Engine for recorded (batch) sessions. Defaults to `adapter`; a server
   *  whose live route is browser-direct still transcribes recordings itself. */
  batchAdapter?: SttAdapter | null | (() => SttAdapter | null);
  /** Recorded audio cap. Defaults: DICTATION_RECORDING_LIMITS.maxDurationMs
   *  of DICTATION_FORMAT audio. */
  maxBatchBytes?: number;
  maxBatchDurationMs?: number;
  /** Longest piece of a recording per provider request. Default
   *  DICTATION_RECORDING_LIMITS.segmentMs. */
  recordingSegmentMs?: number;
  /** Pieces of one recording transcribed at once. Default 3. */
  recordingSegmentConcurrency?: number;
  /** Highest chunk seq a recording may use. Default 1024. */
  maxBatchChunks?: number;
  /** A recording whose upload stalls this long expires. Default 5 min. */
  batchIdleTimeoutMs?: number;
  /** Deadline for the provider to transcribe one piece of a recording.
   *  Default 5 min. */
  batchTimeoutMs?: number;
  /** Told of every provider failure, for the server's own log. Carries the
   *  engine, the phase and the code or HTTP status; never audio, text or a key. */
  onFailure?: (info: { engine: string; phase: "push" | "finalize"; code?: string; status?: number }) => void;
  /** Server-side privacy/policy gate applied after normalization and before any provider sees context. */
  contextFilter?: (context: DictationContext) => DictationContext;
  /** Maximum simultaneously recording/finalizing sessions. Completed results do not consume this budget. */
  maxSessions?: number;
  maxBytes?: number;
  maxDurationMs?: number;
  maxSeqGap?: number;
  maxBufferedChunks?: number;
  maxBufferedBytes?: number;
  /** Recording session with no activity for this long expires. Default 2 min. */
  idleTimeoutMs?: number;
  /** Keep done/failed result metadata this long for idempotent finalize/get. Default 5 min. */
  resultRetentionMs?: number;
  /** Deterministic test seam. */
  now?: () => number;
}

export interface DictationService {
  /** Binary hot-path decoding stays package-owned; the core WS gateway only
   * consumes this structural method and never imports @polyth/dictation. */
  decodeAudioFrame(value: ArrayBuffer | ArrayBufferView): DictationAudioFrame | null;
  capability(mode?: DictationSessionMode): { available: boolean; engine?: string; reason?: string; live?: boolean };
  create(input: {
    sessionId?: string;
    language?: string;
    context?: Partial<DictationContext>;
    mode?: DictationSessionMode;
  }): DictationSessionDto;
  get(id: string): DictationSessionDto | null;
  push(id: string, seq: number, pcm: Uint8Array): Promise<DictationChunkResult>;
  finalize(id: string): Promise<DictationSessionDto>;
  cancel(id: string): void;
  /** Package/server teardown: cancel live provider work and forget retained results. */
  closeAll(): void;
}

interface SessionState {
  dto: DictationSessionDto;
  /** Live provider stream; null for a batch session. */
  stream: SttStream | null;
  adapter: SttAdapter;
  language?: string;
  context: DictationContext;
  /** Batch: uploaded chunks by seq until finalize joins them. */
  recorded: Map<number, Uint8Array>;
  /** Batch: aborts the provider call on cancel, teardown or deadline. */
  abort: AbortController | null;
  bytes: number;
  revision: number;
  finalizeP: Promise<DictationSessionDto> | null;
  pending: Map<number, Uint8Array>;
  /** Accepted but not yet acknowledged seqs, including the one currently in provider.push(). */
  acceptedSeqs: Set<number>;
  pendingBytes: number;
  lastActivityAt: number;
  /** Serializes provider writes. Vendor streams are not assumed re-entrant. */
  providerTail: Promise<void>;
  /** Finalization closes admission synchronously before waiting for the provider tail. */
  acceptingAudio: boolean;
}

const err = (code: string, message: string): Error => Object.assign(new Error(message), { code });
const copyDto = (dto: DictationSessionDto): DictationSessionDto => ({
  ...dto,
  format: { ...dto.format },
  timing: { ...dto.timing },
  metrics: { ...dto.metrics },
});

export function createDictationService(opts: DictationServiceOptions = {}): DictationService {
  const selector = (value: DictationServiceOptions["adapter"]) =>
    typeof value === "function" ? value : () => (value as SttAdapter | null | undefined) ?? null;
  const adapterOf = selector(opts.adapter);
  const batchAdapterOf = opts.batchAdapter === undefined ? adapterOf : selector(opts.batchAdapter);
  const maxSessions = opts.maxSessions ?? 8;
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  const maxDurationMs = opts.maxDurationMs ?? 120_000;
  const maxSeqGap = opts.maxSeqGap ?? 256;
  const maxBufferedChunks = opts.maxBufferedChunks ?? 256;
  const maxBufferedBytes = opts.maxBufferedBytes ?? 2 * 1024 * 1024;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 120_000;
  const resultRetentionMs = opts.resultRetentionMs ?? 5 * 60_000;
  const maxBatchDurationMs = opts.maxBatchDurationMs ?? DICTATION_RECORDING_LIMITS.maxDurationMs;
  const maxBatchBytes = opts.maxBatchBytes
    ?? Math.ceil((DICTATION_RECORDING_LIMITS.maxDurationMs * DICTATION_FORMAT.sampleRate * DICTATION_FORMAT.channels * 2) / 1000);
  const recordingSegmentMs = opts.recordingSegmentMs ?? DICTATION_RECORDING_LIMITS.segmentMs;
  const recordingSegmentConcurrency = Math.max(1, opts.recordingSegmentConcurrency ?? 3);
  const maxBatchChunks = opts.maxBatchChunks ?? 1024;
  const batchIdleTimeoutMs = opts.batchIdleTimeoutMs ?? 5 * 60_000;
  const batchTimeoutMs = opts.batchTimeoutMs ?? 5 * 60_000;
  const now = opts.now ?? Date.now;
  const sessions = new Map<string, SessionState>();

  const durationMs = (bytes: number): number =>
    (bytes / (DICTATION_FORMAT.sampleRate * 2 * DICTATION_FORMAT.channels)) * 1000;

  const liveCount = (): number => {
    let count = 0;
    for (const s of sessions.values()) {
      if (s.dto.status === "recording" || s.dto.status === "finalizing" || s.dto.status === "starting") count++;
    }
    return count;
  };

  const clearAudioState = (s: SessionState): void => {
    s.pending.clear();
    s.acceptedSeqs.clear();
    s.pendingBytes = 0;
    s.recorded.clear();
  };

  /** Stop provider work: the live stream, or a recording's provider call. */
  const stopWork = (s: SessionState): void => {
    void s.stream?.cancel?.();
    s.abort?.abort(err("session_expired", "dictation was cancelled"));
  };

  const idleLimit = (s: SessionState): number => s.dto.mode === "batch" ? batchIdleTimeoutMs : idleTimeoutMs;

  const sweep = (): void => {
    const at = now();
    for (const [id, s] of sessions) {
      if (s.dto.status === "recording" && at - s.lastActivityAt > idleLimit(s)) {
        stopWork(s);
        clearAudioState(s);
        sessions.delete(id);
        continue;
      }
      if ((s.dto.status === "done" || s.dto.status === "failed") && at - s.lastActivityAt > resultRetentionMs) {
        sessions.delete(id);
      }
    }
  };

  const stateOf = (id: string): SessionState => {
    const s = sessions.get(id);
    if (!s) throw err("not-found", `dictation session ${id} not found`);
    if (s.dto.status === "recording" && now() - s.lastActivityAt > idleLimit(s)) {
      stopWork(s);
      clearAudioState(s);
      sessions.delete(id);
      throw err("session_expired", `dictation session ${id} expired after inactivity`);
    }
    return s;
  };

  const fail = (s: SessionState, code: string, message: string): never => {
    s.dto.status = "failed";
    s.acceptingAudio = false;
    s.lastActivityAt = now();
    stopWork(s);
    clearAudioState(s);
    throw err(code, message);
  };

  const reported = (s: SessionState, phase: "push" | "finalize", error: unknown): void => {
    const failed = error as { code?: unknown; status?: unknown } | null;
    try {
      opts.onFailure?.({
        engine: s.adapter.engine,
        phase,
        ...(typeof failed?.code === "string" ? { code: failed.code } : {}),
        ...(typeof failed?.status === "number" ? { status: failed.status } : {}),
      });
    } catch { /* a log line never changes the run */ }
  };

  const failWith = (s: SessionState, error: unknown): never => {
    reported(s, "push", error);
    s.dto.metrics.providerErrors++;
    s.dto.status = "failed";
    s.acceptingAudio = false;
    s.lastActivityAt = now();
    stopWork(s);
    clearAudioState(s);
    throw error;
  };

  const refreshPartial = (s: SessionState): void => {
    const partial = s.stream?.partial?.() ?? "";
    if (!partial || partial === s.dto.transcript) return;
    s.dto.transcript = partial;
    s.revision++;
    if (s.dto.timing.firstPartialMs === undefined) {
      s.dto.timing.firstPartialMs = Math.max(0, now() - s.dto.timing.startedAt);
    }
  };

  const queueProviderDrain = (s: SessionState): Promise<void> => {
    const stream = s.stream!;
    const task = s.providerTail.then(async () => {
      for (;;) {
        const nextSeq = s.dto.acknowledgedSeq + 1;
        const next = s.pending.get(nextSeq);
        if (!next) break;
        s.pending.delete(nextSeq);
        s.pendingBytes -= next.byteLength;
        try {
          await stream.push(next);
        } catch (error) {
          failWith(s, error);
        }
        s.dto.acknowledgedSeq = nextSeq;
        s.acceptedSeqs.delete(nextSeq);
        const elapsed = Math.max(0, now() - s.dto.timing.startedAt);
        if (s.dto.timing.connectMs === undefined) s.dto.timing.connectMs = elapsed;
        if (s.dto.timing.firstAudioMs === undefined) s.dto.timing.firstAudioMs = elapsed;
        refreshPartial(s);
      }
    });
    s.providerTail = task;
    return task;
  };

  /** A recording chunk is only stored: nothing reaches the provider before
   *  finalize. A resent chunk is a duplicate, never a second copy. */
  const pushRecorded = (s: SessionState, seq: number, pcm: Uint8Array): DictationChunkResult => {
    if (!Number.isInteger(seq) || seq < 1 || seq > maxBatchChunks) {
      throw err("invalid-input", `recording chunk seq must be 1..${maxBatchChunks}`);
    }
    if (pcm.byteLength === 0) throw err("invalid-input", "recording chunk is empty");
    if ((pcm.byteLength & 1) !== 0) throw err("audio_format_error", "pcm_s16le chunks must contain whole 16-bit samples");
    s.lastActivityAt = now();
    const existing = s.recorded.get(seq);
    if (existing || seq <= s.dto.acknowledgedSeq) {
      if (existing && existing.byteLength !== pcm.byteLength) {
        throw err("conflict", `recording chunk ${seq} was already received with different audio`);
      }
      s.dto.metrics.duplicateFrames++;
      return { ack: s.dto.acknowledgedSeq, duplicate: true };
    }
    if (s.bytes + pcm.byteLength > maxBatchBytes || durationMs(s.bytes + pcm.byteLength) > maxBatchDurationMs) {
      return fail(s, "too-long", "recording exceeded the audio cap");
    }
    if (seq > s.dto.acknowledgedSeq + 1) s.dto.metrics.reorderedFrames++;
    s.recorded.set(seq, pcm.slice());
    s.bytes += pcm.byteLength;
    s.dto.metrics.acceptedFrames++;
    s.dto.metrics.audioBytes = s.bytes;
    s.dto.metrics.audioDurationMs = durationMs(s.bytes);
    while (s.recorded.has(s.dto.acknowledgedSeq + 1)) s.dto.acknowledgedSeq++;
    return {
      ack: s.dto.acknowledgedSeq,
      duplicate: false,
      ...(s.dto.acknowledgedSeq < seq ? { buffered: true } : {}),
    };
  };

  /** Transcribe one piece under its own deadline; the session's controller
   *  (cancel, teardown, a failed sibling piece) still stops it. A provider
   *  that answers "rate limited, retry in N s" is waited for and asked again,
   *  a few times: a long take is many requests, and Groq's free tier allows
   *  20 a minute. */
  const transcribePiece = async (s: SessionState, audio: Uint8Array, session: AbortSignal): Promise<string> => {
    let waited = 0;
    for (let attempt = 1; ; attempt++) {
      session.throwIfAborted();
      const controller = new AbortController();
      const forward = () => controller.abort(session.reason);
      session.addEventListener("abort", forward, { once: true });
      const timer = setTimeout(() => controller.abort(new DictationError(
        "network_error",
        `speech-to-text did not answer within ${Math.round(batchTimeoutMs / 1000)} s`,
      )), batchTimeoutMs);
      try {
        return await transcribeRecording(s.adapter, {
          audio,
          format: s.dto.format,
          ...(s.language ? { language: s.language } : {}),
          context: s.context,
          signal: controller.signal,
        });
      } catch (error) {
        const pause = error instanceof DictationError && error.code === "rate_limited"
          ? error.retryAfterMs ?? RATE_LIMIT_PAUSE_MS * attempt
          : Infinity;
        if (attempt >= RATE_LIMIT_ATTEMPTS || pause > RATE_LIMIT_MAX_PAUSE_MS || waited + pause > RATE_LIMIT_MAX_WAIT_MS) throw error;
        waited += pause;
        s.lastActivityAt = now();
        await new Promise<void>((resolve, reject) => {
          const done = () => { clearTimeout(wake); reject(session.reason); };
          const wake = setTimeout(() => { session.removeEventListener("abort", done); resolve(); }, pause);
          session.addEventListener("abort", done, { once: true });
        });
      } finally {
        clearTimeout(timer);
        session.removeEventListener("abort", forward);
      }
    }
  };

  /** Join the uploaded chunks (finalize already checked there is no gap)
   *  and transcribe the recording. A recording longer than one provider
   *  request may carry is cut at pauses into pieces, transcribed a few at a
   *  time and joined in order: the person sees one transcript. */
  const transcribeRecorded = async (s: SessionState): Promise<string> => {
    const audio = new Uint8Array(s.bytes);
    let at = 0;
    for (let seq = 1; seq <= s.dto.acknowledgedSeq; seq++) {
      const chunk = s.recorded.get(seq)!;
      audio.set(chunk, at);
      at += chunk.byteLength;
    }
    s.recorded.clear();
    s.dto.status = "finalizing";
    s.lastActivityAt = now();
    if (audio.byteLength === 0) return "";
    const controller = new AbortController();
    s.abort = controller;
    try {
      const first = Math.max(0, now() - s.dto.timing.startedAt);
      s.dto.timing.connectMs ??= first;
      s.dto.timing.firstAudioMs ??= first;
      const pieces = splitRecording(audio, s.dto.format, recordingSegmentMs);
      if (pieces.length === 1) return await transcribePiece(s, audio, controller.signal);
      const texts: string[] = new Array(pieces.length).fill("");
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < pieces.length) {
          const index = next++;
          texts[index] = (await transcribePiece(s, pieces[index]!, controller.signal)).trim();
          s.lastActivityAt = now();
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(recordingSegmentConcurrency, pieces.length) }, worker));
      } catch (error) {
        // One lost piece loses the transcript: stop the others now.
        controller.abort(error);
        throw error;
      }
      return texts.filter(Boolean).join(" ");
    } finally {
      s.abort = null;
    }
  };

  return {
    decodeAudioFrame(value) {
      return isDictationAudioFrame(value) ? decodeDictationAudioFrame(value) : null;
    },

    capability(mode = "stream") {
      const adapter = mode === "batch" ? batchAdapterOf() : adapterOf();
      if (!adapter) return { available: false, reason: opts.unavailableReason ?? "no speech-to-text engine configured" };
      return { available: true, engine: adapter.engine, live: mode !== "batch" && adapter.batchOnly !== true };
    },

    create(input) {
      sweep();
      const mode: DictationSessionMode = input.mode === "batch" ? "batch" : "stream";
      const adapter = mode === "batch" ? batchAdapterOf() : adapterOf();
      if (!adapter) throw err("unavailable", opts.unavailableReason ?? "no speech-to-text engine configured");
      if (liveCount() >= maxSessions) throw err("limit", `too many live dictation sessions (max ${maxSessions})`);
      const id = randomUUID();
      const startedAt = now();
      const normalizedContext = normalizeDictationContext({
        ...(input.context ?? {}),
        language: input.language ?? input.context?.language ?? "auto",
      });
      const context = opts.contextFilter
        ? normalizeDictationContext(opts.contextFilter(normalizedContext))
        : normalizedContext;
      const language = context.language !== "auto" ? context.language : undefined;
      const dto: DictationSessionDto = {
        id,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        mode,
        status: "recording",
        format: { ...DICTATION_FORMAT },
        acknowledgedSeq: 0,
        transcript: "",
        timing: { startedAt },
        metrics: {
          provider: adapter.engine,
          audioBytes: 0,
          audioDurationMs: 0,
          acceptedFrames: 0,
          duplicateFrames: 0,
          reorderedFrames: 0,
          providerErrors: 0,
        },
      };
      sessions.set(id, {
        dto,
        stream: mode === "stream"
          ? adapter.createStream({ format: dto.format, ...(language ? { language } : {}), context })
          : null,
        adapter,
        ...(language ? { language } : {}),
        context,
        recorded: new Map(),
        abort: null,
        bytes: 0,
        revision: 0,
        finalizeP: null,
        pending: new Map(),
        acceptedSeqs: new Set(),
        pendingBytes: 0,
        lastActivityAt: startedAt,
        providerTail: Promise.resolve(),
        acceptingAudio: true,
      });
      return copyDto(dto);
    },

    get(id) {
      sweep();
      const s = sessions.get(id);
      return s ? copyDto(s.dto) : null;
    },

    async push(id, seq, pcm) {
      const s = stateOf(id);
      if (s.dto.status !== "recording" || !s.acceptingAudio) {
        throw err("conflict", `dictation is ${s.dto.status === "recording" ? "finalizing" : s.dto.status}`);
      }
      if (s.dto.mode === "batch") return pushRecorded(s, seq, pcm);
      if (!Number.isInteger(seq) || seq < 1 || seq > 0xffff_ffff) throw err("invalid-input", "seq must be a positive uint32");
      if ((pcm.byteLength & 1) !== 0) throw err("audio_format_error", "pcm_s16le chunks must contain whole 16-bit samples");
      s.lastActivityAt = now();

      if (seq <= s.dto.acknowledgedSeq || s.acceptedSeqs.has(seq)) {
        s.dto.metrics.duplicateFrames++;
        return { ack: s.dto.acknowledgedSeq, duplicate: true, ...currentTranscript(s) };
      }

      const distance = seq - s.dto.acknowledgedSeq;
      if (distance > maxSeqGap) {
        return fail(s, "gap", `audio gap: expected near seq ${s.dto.acknowledgedSeq + 1}, got ${seq}`);
      }
      if (s.bytes + pcm.byteLength > maxBytes || durationMs(s.bytes + pcm.byteLength) > maxDurationMs) {
        return fail(s, "too-long", "dictation exceeded the audio cap");
      }
      if (s.pending.size >= maxBufferedChunks || s.pendingBytes + pcm.byteLength > maxBufferedBytes) {
        return fail(s, "backpressure_overflow", "dictation reorder buffer overflowed");
      }

      const retained = pcm.slice();
      if (seq > s.dto.acknowledgedSeq + 1) s.dto.metrics.reorderedFrames++;
      s.pending.set(seq, retained);
      s.acceptedSeqs.add(seq);
      s.pendingBytes += retained.byteLength;
      s.bytes += retained.byteLength;
      s.dto.metrics.acceptedFrames++;
      s.dto.metrics.audioBytes = s.bytes;
      s.dto.metrics.audioDurationMs = durationMs(s.bytes);

      await queueProviderDrain(s);
      s.lastActivityAt = now();
      refreshPartial(s);
      return {
        ack: s.dto.acknowledgedSeq,
        duplicate: false,
        ...(s.dto.acknowledgedSeq < seq ? { buffered: true } : {}),
        ...currentTranscript(s),
      };
    },

    async finalize(id) {
      const s = stateOf(id);
      if (s.dto.status === "done") return copyDto(s.dto);
      if (s.dto.status === "failed") throw err("conflict", "dictation failed");
      if (s.finalizeP) return s.finalizeP;

      s.acceptingAudio = false;
      const operation = (async (): Promise<DictationSessionDto> => {
        let text: string;
        if (s.dto.mode === "batch") {
          // Missing chunks leave the session recording, so the client can
          // resend them and finalize again.
          if (s.recorded.size !== s.dto.acknowledgedSeq) {
            s.acceptingAudio = true;
            throw err("gap", `cannot finalize a recording without chunk ${s.dto.acknowledgedSeq + 1}`);
          }
          try {
            text = await transcribeRecorded(s);
          } catch (error) {
            reported(s, "finalize", error);
            s.dto.metrics.providerErrors++;
            s.dto.status = "failed";
            s.acceptingAudio = false;
            s.lastActivityAt = now();
            clearAudioState(s);
            throw error;
          }
        } else {
          await s.providerTail;
          if (s.pending.size > 0) {
            s.acceptingAudio = true;
            throw err("gap", `cannot finalize with missing audio before seq ${Math.min(...s.pending.keys())}`);
          }
          s.dto.status = "finalizing";
          s.lastActivityAt = now();
          try {
            text = await s.stream!.finalize();
          } catch (error) {
            reported(s, "finalize", error);
            s.dto.metrics.providerErrors++;
            s.dto.status = "failed";
            s.acceptingAudio = false;
            s.lastActivityAt = now();
            clearAudioState(s);
            throw error;
          }
        }
        s.dto.transcript = text;
        s.revision++;
        s.dto.status = "done";
        s.dto.timing.finalMs = Math.max(0, now() - s.dto.timing.startedAt);
        s.lastActivityAt = now();
        clearAudioState(s);
        return copyDto(s.dto);
      })();
      s.finalizeP = operation;
      try {
        return await operation;
      } catch (error) {
        if (s.dto.status === "recording") {
          s.finalizeP = null;
          s.acceptingAudio = true;
        }
        throw error;
      }
    },

    cancel(id) {
      const s = sessions.get(id);
      if (!s) return;
      s.acceptingAudio = false;
      stopWork(s);
      clearAudioState(s);
      sessions.delete(id);
    },

    closeAll() {
      for (const s of sessions.values()) {
        s.acceptingAudio = false;
        stopWork(s);
        clearAudioState(s);
      }
      sessions.clear();
    },
  };

  function currentTranscript(s: SessionState): { transcript?: { revision: number; text: string; final: boolean } } {
    if (s.revision === 0) return {};
    return { transcript: { revision: s.revision, text: s.dto.transcript, final: s.dto.status === "done" } };
  }
}

// ---------------------------------------------------------------- client-side replay buffer

export interface BufferedChunk { seq: number; pcm: Uint8Array }

export interface ChunkBuffer {
  push(pcm: Uint8Array): number;
  ack(seq: number): void;
  unacked(): BufferedChunk[];
  dropped(): number;
  bytes(): number;
}

export function createChunkBuffer(opts: { maxBytes?: number } = {}): ChunkBuffer {
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const chunks: BufferedChunk[] = [];
  let nextSeq = 1;
  let total = 0;
  let droppedCount = 0;
  return {
    push(pcm) {
      const seq = nextSeq++;
      chunks.push({ seq, pcm });
      total += pcm.byteLength;
      while (total > maxBytes && chunks.length > 1) {
        const evicted = chunks.shift()!;
        total -= evicted.pcm.byteLength;
        droppedCount++;
      }
      return seq;
    },
    ack(seq) {
      while (chunks.length > 0 && chunks[0]!.seq <= seq) {
        total -= chunks.shift()!.pcm.byteLength;
      }
    },
    unacked: () => [...chunks],
    dropped: () => droppedCount,
    bytes: () => total,
  };
}
