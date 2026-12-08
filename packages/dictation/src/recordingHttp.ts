// One provider HTTP request that transcribes a finished recording. Failures
// become dictation error codes so failover and the client treat them the same
// way as live-stream failures. Works in Node and browsers (fetch is global).
import { DictationError } from "./providers.ts";

/** The provider's own short reason from an error body, single-line, bounded,
 *  with anything key-shaped masked: it is shown to the person. */
export const errorDetail = (body: string): string => {
  let text = body;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown; detail?: unknown };
    const error = parsed.error;
    const picked = typeof error === "object" && error !== null && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : [error, parsed.message, parsed.detail].find((value) => typeof value === "string");
    if (typeof picked === "string") text = picked;
  } catch {
    // Not JSON: an HTML error page carries no reason worth showing.
    if (/^\s*</.test(body)) return "";
  }
  const line = text
    .replace(/\b(?:Bearer\s+)?(?:sk|gsk|key|xai)[-_][A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

export const statusFailure = (provider: string, status: number, retryAfter: string | null, detail = ""): DictationError => {
  const message = detail ? `${provider} returned HTTP ${status}: ${detail}` : `${provider} returned HTTP ${status}`;
  if (status === 401 || status === 403) return new DictationError("invalid_credentials", message, { status });
  if (status === 429) {
    const seconds = Number(retryAfter);
    return new DictationError("rate_limited", message, Number.isFinite(seconds) && seconds > 0 ? { retryAfterMs: seconds * 1000, status } : { status });
  }
  if (status === 413 || status === 415) return new DictationError("audio_format_error", message, { status });
  return new DictationError("provider_unavailable", message, { status });
};

/** POST a recording and return the response body text. */
export async function postRecording(
  provider: string,
  fetchFn: typeof fetch,
  url: string,
  init: {
    headers?: Record<string, string>;
    body: BodyInit;
    signal?: AbortSignal;
    /** A provider's own reading of an error body; the status decides otherwise. */
    failure?: (status: number, body: string) => DictationError | undefined;
  },
): Promise<string> {
  const { failure, ...request } = init;
  let response: Response;
  try {
    response = await fetchFn(url, { method: "POST", ...request });
  } catch (error) {
    // A deadline or cancel carries its own reason; anything else is the network.
    if (init.signal?.aborted) throw init.signal.reason ?? error;
    throw new DictationError(
      "network_error",
      `${provider} request failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const raw = await response.text();
  if (!response.ok) {
    throw failure?.(response.status, raw)
      ?? statusFailure(provider, response.status, response.headers.get("retry-after"), errorDetail(raw));
  }
  return raw;
}

/** A WAV file body for fetch/FormData. */
export const wavBlob = (wav: Uint8Array): Blob =>
  new Blob([wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) as ArrayBuffer], { type: "audio/wav" });

/** Parse a JSON response or fail with a protocol error naming the provider. */
export function recordingJson<T>(provider: string, raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new DictationError("protocol_error", `${provider} returned a response that is not JSON`, { cause: error });
  }
}

/** ISO-639-1 base of a BCP-47 tag, or undefined for "auto". */
export const recordingLanguage = (language?: string): string | undefined => {
  const base = language?.trim().toLowerCase().split(/[-_]/, 1)[0];
  return base && base !== "auto" && /^[a-z]{2,3}$/.test(base) ? base : undefined;
};
