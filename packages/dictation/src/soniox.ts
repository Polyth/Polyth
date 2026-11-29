// Soniox speech-to-text: live over its WebSocket API (partial and final tokens),
// finished recordings through the async files + transcriptions API.
//   https://docs.soniox.com/api-reference/stt/websocket-api
//   https://docs.soniox.com/stt/async/async-transcription
//   https://docs.soniox.com/stt/models  (stt-rt-v6 / stt-async-v6)
//   https://docs.soniox.com/authentication  (Authorization: Bearer)
// Only the US hosts are used; a key of a regional (EU/JP/IN) project belongs to
// other hosts (https://docs.soniox.com/data-residency) and is refused here.
// Soniox documents no training on customer data, so there is no opt-out to send:
//   https://docs.soniox.com/security-and-privacy
import WebSocket from "ws";
import { DictationError, type DictationContext } from "./providers.ts";
import { recordingJson, statusFailure, wavBlob } from "./recordingHttp.ts";
import type { DictationFormat, SttAdapter, SttStream } from "./streaming.ts";
import { pcmToWav } from "./whisper.ts";

const STREAM_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
const API_URL = "https://api.soniox.com/v1";
const DEFAULT_MODEL = "stt-rt-v6";
const DEFAULT_RECORDING_MODEL = "stt-async-v6";
/** One WebSocket message holds at most 2,097,144 bytes of audio. */
const MAX_MESSAGE_BYTES = 2_097_144;
const MAX_PROVIDER_BUFFER = 2 * 1024 * 1024;
const FINAL_TIMEOUT_MS = 12_000;
/** A silent stream ends after 20 s; a keepalive at least that often holds it:
 *  https://docs.soniox.com/stt/rt/connection-keepalive */
const KEEPALIVE_MS = 8_000;
const POLL_MS = 1_000;
/** Deadline for each of the two deletes after a recording. */
const CLEANUP_TIMEOUT_MS = 10_000;

/** https://docs.soniox.com/stt/concepts/supported-languages (read 2026-11-29). */
export const SONIOX_LANGUAGES: readonly string[] = (
  "af sq ar az eu be bn bs bg ca zh hr cs da nl en et fi fr gl de el gu he hi hu id it ja kn kk ko lv lt mk ms ml mr no fa "
  + "pl pt pa ro ru sr sk sl es sw sv tl ta te th tr uk ur vi cy"
).split(" ");
const LANGUAGES = new Set(SONIOX_LANGUAGES);

/** The Soniox code for a package language tag (`uk-UA` → `uk`), or undefined
 *  when Soniox does not list the language. */
export function sonioxLanguage(tag: string): string | undefined {
  const base = tag.trim().toLowerCase().split(/[-_]/, 1)[0] ?? "";
  const code = base === "nb" || base === "nn" ? "no" : base === "fil" ? "tl" : base;
  return LANGUAGES.has(code) ? code : undefined;
}

interface SocketLike {
  readyState: number;
  bufferedAmount: number;
  on(event: "open", listener: () => void): this;
  on(event: "message", listener: (data: unknown) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  send(data: string | Uint8Array, callback?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
}

export interface SonioxSttOptions {
  apiKey: string;
  model?: string;
  /** Model for finished recordings. */
  recordingModel?: string;
  /** Test seams; production uses `ws`, `fetch` and the documented hosts. */
  connect?: (url: string, headers: Record<string, string>) => SocketLike;
  fetchFn?: typeof fetch;
  finalTimeoutMs?: number;
  keepAliveMs?: number;
  pollIntervalMs?: number;
}

interface SonioxToken {
  text?: unknown;
  is_final?: unknown;
}

interface SonioxMessage {
  tokens?: SonioxToken[];
  finished?: boolean;
  error_code?: number;
  error_type?: string;
  error_message?: string;
}

/** `error_type` and the HTTP-like status of
 *  https://docs.soniox.com/api-reference/errors */
const sonioxError = (status: number, type: string, message: string): DictationError => {
  const text = message || `Soniox error${type ? ` (${type})` : ""}`;
  if (status === 401 || status === 403 || type === "unauthenticated" || type === "permission_denied") {
    return new DictationError("invalid_credentials", text);
  }
  // 402: the prepaid balance or a monthly budget is used up.
  if (status === 402 || status === 429 || type === "limit_exceeded" || /exhausted|max_concurrent/.test(type)) {
    return new DictationError("rate_limited", text, status === 429 ? { retryAfterMs: 5_000 } : {});
  }
  if (/language/i.test(message)) return new DictationError("unsupported_language", text);
  if (status === 408) return new DictationError("network_error", text);
  if (status === 413 || (status === 400 && /audio/i.test(message))) return new DictationError("audio_format_error", text);
  return new DictationError("provider_unavailable", text);
};

/** Language fields shared by the live and file requests. A stated language is
 *  the hint; "auto" turns language identification on, hinted by the locales the
 *  caller expects. */
const languageConfig = (language: string | undefined, context?: DictationContext) => {
  const value = (language ?? context?.language ?? "").trim();
  if (value && value.toLowerCase() !== "auto") {
    const code = sonioxLanguage(value);
    if (!code) throw new DictationError("unsupported_language", `Soniox does not list the language ${value}`);
    return { language_hints: [code] };
  }
  const hints = [...new Set((context?.localeHints ?? []).map(sonioxLanguage).filter((code): code is string => !!code))];
  return { enable_language_identification: true, ...(hints.length ? { language_hints: hints } : {}) };
};

/** Custom words only: the server strips them unless context injection is on.
 *  The whole context stays well under its 8,000-token limit:
 *  https://docs.soniox.com/stt/concepts/context */
const contextConfig = (context?: DictationContext) => {
  if (!context) return {};
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of [...(context.keywords ?? []), ...Object.entries(context.glossary ?? {}).flat()]) {
    const term = raw.trim().replace(/\s+/g, " ").slice(0, 96);
    const key = term.toLocaleLowerCase();
    if (!term || seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= 64) break;
  }
  return terms.length ? { context: { terms } } : {};
};

/** Token texts carry their own spacing; `<end>` and `<fin>` are markers. */
const tokenText = (token: SonioxToken): string =>
  typeof token.text === "string" && token.text !== "<end>" && token.text !== "<fin>" ? token.text : "";

export function createSonioxSttAdapter(options: SonioxSttOptions): SttAdapter {
  if (!options.apiKey.trim()) throw new DictationError("invalid_credentials", "Soniox API key is missing");
  const checkFormat = (format: DictationFormat) => {
    if (format.encoding !== "pcm_s16le" || format.channels !== 1) {
      throw new DictationError("audio_format_error", "Soniox adapter expects mono pcm_s16le");
    }
  };
  return {
    engine: "soniox",
    async transcribe({ audio, format, language, context, signal }) {
      if (audio.byteLength === 0) return "";
      checkFormat(format);
      return transcribeFile(options, pcmToWav(audio, format), languageConfig(language, context), context, signal);
    },
    createStream({ format, language, context }): SttStream {
      checkFormat(format);
      return createStream(options, format, languageConfig(language, context), context);
    },
  };
}

async function transcribeFile(
  options: SonioxSttOptions,
  wav: Uint8Array,
  language: ReturnType<typeof languageConfig>,
  context: DictationContext | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  const fetchFn = options.fetchFn ?? fetch;
  const authorization = `Bearer ${options.apiKey}`;

  const call = async <T>(method: "GET" | "POST", path: string, body?: BodyInit, json = false): Promise<T> => {
    let response: Response;
    try {
      response = await fetchFn(`${API_URL}${path}`, {
        method,
        headers: { Authorization: authorization, ...(json ? { "Content-Type": "application/json" } : {}) },
        ...(body === undefined ? {} : { body }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      throw new DictationError("network_error", `Soniox request failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    const raw = await response.text();
    if (!response.ok) {
      let detail: { error_type?: unknown; message?: unknown } = {};
      try { detail = JSON.parse(raw) as typeof detail; } catch { /* a proxy's page: the status decides */ }
      if (typeof detail.error_type === "string") {
        throw sonioxError(response.status, detail.error_type, `Soniox returned HTTP ${response.status}: ${String(detail.message ?? detail.error_type)}`);
      }
      throw statusFailure("Soniox", response.status, response.headers.get("retry-after"));
    }
    return recordingJson<T>("Soniox", raw);
  };
  const idOf = (value: { id?: unknown }): string => {
    if (typeof value.id !== "string" || !value.id) throw new DictationError("protocol_error", "Soniox returned no id");
    return value.id;
  };
  /** Best effort: Soniox deletes anything left after 30 days. */
  const remove = async (path: string): Promise<void> => {
    try {
      await fetchFn(`${API_URL}${path}`, {
        method: "DELETE",
        headers: { Authorization: authorization },
        signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
      });
    } catch { /* the transcript is already decided */ }
  };

  let fileId = "";
  let transcriptionId = "";
  try {
    const form = new FormData();
    form.append("file", wavBlob(wav), "audio.wav");
    fileId = idOf(await call<{ id?: unknown }>("POST", "/files", form));
    transcriptionId = idOf(await call<{ id?: unknown }>("POST", "/transcriptions", JSON.stringify({
      model: options.recordingModel?.trim() || DEFAULT_RECORDING_MODEL,
      file_id: fileId,
      ...language,
      ...contextConfig(context),
    }), true));
    for (;;) {
      signal?.throwIfAborted();
      const job = await call<{ status?: unknown; error_type?: unknown; error_message?: unknown }>("GET", `/transcriptions/${encodeURIComponent(transcriptionId)}`);
      if (job.status === "completed") break;
      if (job.status === "error") {
        throw sonioxError(0, String(job.error_type ?? ""), String(job.error_message ?? "Soniox could not transcribe the recording"));
      }
      if (job.status !== "queued" && job.status !== "processing") {
        throw new DictationError("protocol_error", "Soniox returned an unknown transcription status");
      }
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal!.reason); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, options.pollIntervalMs ?? POLL_MS);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    const transcript = await call<{ text?: unknown }>("GET", `/transcriptions/${encodeURIComponent(transcriptionId)}/transcript`);
    if (typeof transcript.text !== "string") throw new DictationError("protocol_error", "Soniox returned no transcript");
    return transcript.text.trim();
  } finally {
    // The recording and its text are not left in the account. A transcription
    // still processing cannot be deleted; its file can.
    if (transcriptionId) await remove(`/transcriptions/${encodeURIComponent(transcriptionId)}`);
    if (fileId) await remove(`/files/${encodeURIComponent(fileId)}`);
  }
}

function createStream(
  options: SonioxSttOptions,
  format: DictationFormat,
  language: ReturnType<typeof languageConfig>,
  context: DictationContext | undefined,
): SttStream {
  const connect = options.connect ?? ((url, headers) => new WebSocket(url, { headers }) as unknown as SocketLike);
  const socket = connect(STREAM_URL, { Authorization: `Bearer ${options.apiKey}` });
  let committed = "";
  let interim = "";
  let finished = false;
  let closed = false;
  let failure: DictationError | null = null;
  let finalRequested = false;
  let finalResolve: ((text: string) => void) | null = null;
  let finalReject: ((error: Error) => void) | null = null;
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  let lastSentAt = 0;
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // A stream that fails before any write is reported by the next call.
  ready.catch(() => {});

  const stopKeepAlive = () => {
    clearInterval(keepAlive);
    keepAlive = undefined;
  };
  const reject = (error: DictationError) => {
    failure ??= error;
    stopKeepAlive();
    readyReject(failure);
    finalReject?.(failure);
    finalReject = null;
    finalResolve = null;
  };
  const send = async (data: string | Uint8Array): Promise<void> => {
    if (failure) throw failure;
    if (closed || socket.readyState !== WebSocket.OPEN) throw new DictationError("network_error", "Soniox realtime connection is not open");
    if (socket.bufferedAmount > MAX_PROVIDER_BUFFER) {
      throw new DictationError("backpressure_overflow", "Soniox provider socket buffer overflowed");
    }
    lastSentAt = Date.now();
    await new Promise<void>((resolve, rejectSend) => {
      socket.send(data, (error) => error
        ? rejectSend(new DictationError("network_error", error.message, { cause: error }))
        : resolve());
    });
  };

  socket.on("open", () => {
    void send(JSON.stringify({
      model: options.model?.trim() || DEFAULT_MODEL,
      audio_format: "pcm_s16le",
      sample_rate: format.sampleRate,
      num_channels: format.channels,
      ...language,
      ...contextConfig(context),
    })).then(() => {
      if (failure || closed) return;
      const every = options.keepAliveMs ?? KEEPALIVE_MS;
      keepAlive = setInterval(() => {
        if (finalRequested || Date.now() - lastSentAt < every) return;
        void send(JSON.stringify({ type: "keepalive" })).catch(() => {});
      }, every);
      keepAlive.unref?.();
      readyResolve();
    }, (error) => reject(error instanceof DictationError ? error : new DictationError("network_error", String(error))));
  });
  socket.on("message", (raw) => {
    let message: SonioxMessage;
    try { message = JSON.parse(String(raw)) as SonioxMessage; } catch { return; }
    if (message.error_code || message.error_type) {
      reject(sonioxError(message.error_code ?? 0, message.error_type ?? "", message.error_message ?? ""));
      return;
    }
    if (Array.isArray(message.tokens)) {
      // Final tokens arrive once; the non-final ones are the whole current tail.
      let tail = "";
      for (const token of message.tokens) {
        if (token?.is_final === true) committed += tokenText(token);
        else tail += tokenText(token ?? {});
      }
      interim = tail;
    }
    if (message.finished) {
      finished = true;
      stopKeepAlive();
      finalResolve?.(committed.trim());
      finalResolve = null;
      finalReject = null;
    }
  });
  socket.on("error", (error) => reject(/\b40[13]\b/.test(error.message)
    ? new DictationError("invalid_credentials", "Soniox refused the API key", { cause: error })
    : new DictationError("network_error", error.message || "Soniox connection failed", { cause: error })));
  socket.on("close", (code, reason) => {
    closed = true;
    stopKeepAlive();
    if (!finished) reject(new DictationError("network_error", reason?.toString() || `Soniox realtime connection closed (${code})`));
  });

  return {
    async push(pcm) {
      await ready;
      for (let at = 0; at < pcm.byteLength; at += MAX_MESSAGE_BYTES) {
        await send(pcm.subarray(at, at + MAX_MESSAGE_BYTES));
      }
    },
    partial() {
      return (committed + interim).trim();
    },
    async finalize() {
      await ready;
      if (failure) throw failure;
      if (finalRequested) throw new DictationError("protocol_error", "Soniox finalization is already pending");
      finalRequested = true;
      stopKeepAlive();
      if (finished) return committed.trim();
      const final = new Promise<string>((resolve, rejectFinal) => {
        finalResolve = resolve;
        finalReject = rejectFinal;
      });
      final.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // An empty text frame ends the stream; `finished` follows the last tokens.
        await send("");
        return await Promise.race([final, new Promise<never>((_, rejectTimeout) => {
          timer = setTimeout(
            () => rejectTimeout(new DictationError("network_error", "Timed out waiting for Soniox final transcript")),
            options.finalTimeoutMs ?? FINAL_TIMEOUT_MS,
          );
          timer.unref?.();
        })]);
      } finally {
        clearTimeout(timer);
        if (!closed) {
          closed = true;
          socket.close(1000, "dictation finalized");
        }
      }
    },
    cancel() {
      failure ??= new DictationError("session_expired", "Dictation was cancelled");
      stopKeepAlive();
      readyReject(failure);
      finalReject?.(failure);
      finalReject = null;
      finalResolve = null;
      if (!closed) {
        closed = true;
        socket.close(1000, "dictation cancelled");
      }
    },
  };
}
