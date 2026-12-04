// Whether the chosen listening/speaking service can work now, as far as this
// server can tell without spending anything: is a key held for the host that
// would receive it, did that host (or a free probe) refuse it, can it be
// reached. Only enums and booleans leave this module — never a host name, a
// variable name or a key.
import { createHash } from "node:crypto";
import { VOICE_ENDPOINT_HOSTS } from "./voiceCatalog.ts";

export type VoiceIssue = "needs-key" | "key-rejected" | "needs-download" | "needs-region" | "unreachable";
export type VoiceRole = "listen" | "speak";

/** The environment variable a key for each allowed endpoint host is read from.
 *  Every host in `VOICE_ENDPOINT_HOSTS` has one (pinned by a test), so a key
 *  held for one service is never offered to another. */
export const VOICE_ENDPOINT_KEY_ENV: Readonly<Record<string, string>> = {
  "api.groq.com": "GROQ_API_KEY",
  "api.openai.com": "OPENAI_API_KEY",
  "api.mistral.ai": "MISTRAL_API_KEY",
  "api.fireworks.ai": "FIREWORKS_API_KEY",
  "api.together.xyz": "TOGETHER_API_KEY",
  "api.deepinfra.com": "DEEPINFRA_API_KEY",
};

export const endpointHost = (baseUrl: string | undefined): string => {
  if (!baseUrl) return "";
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return "";
  }
};

export const isVendorHost = (host: string): boolean => VOICE_ENDPOINT_HOSTS.includes(host);

interface EndpointVoice {
  get(): {
    stt: { baseUrl: string };
    tts: { provider?: string; baseUrl: string };
    dictation: { apiKeyEnv: string };
  };
  storedKeys?(): string[];
  resolveKey(section: "stt" | "tts" | "dictation"): string | undefined;
  resolveDictationProviderKey(provider: "openai-compatible"): string | undefined;
}

export interface EndpointKey {
  /** The key this endpoint may be sent, if one is held for it. */
  key: string | undefined;
  /** A known service host: it is never sent a key held for another host. */
  vendor: boolean;
}

/** The key for the OpenAI-compatible listening endpoint. A slot records no
 *  host, so the legacy `stt` slot is lent to a custom URL only; a vendor host
 *  gets its own slot (cleared whenever the host changes) or its own variable. */
export function listenEndpointKey(voice: EndpointVoice, env: Record<string, string | undefined> = process.env): EndpointKey {
  const settings = voice.get();
  const host = endpointHost(settings.stt.baseUrl);
  if (!isVendorHost(host)) {
    return { vendor: false, key: voice.resolveDictationProviderKey("openai-compatible") ?? voice.resolveKey("stt") };
  }
  const named = VOICE_ENDPOINT_KEY_ENV[host]!;
  const own = voice.storedKeys
    ? voice.storedKeys().includes("dictation:openai-compatible") ? voice.resolveDictationProviderKey("openai-compatible") : undefined
    : settings.dictation.apiKeyEnv === named ? voice.resolveDictationProviderKey("openai-compatible") : undefined;
  return { vendor: true, key: own ?? (env[named] || undefined) };
}

/** The key for an OpenAI-compatible speaking endpoint, by the same rule. */
export function speakEndpointKey(voice: EndpointVoice, env: Record<string, string | undefined> = process.env): EndpointKey {
  const host = endpointHost(voice.get().tts.baseUrl);
  if (!isVendorHost(host)) return { vendor: false, key: voice.resolveKey("tts") };
  const named = VOICE_ENDPOINT_KEY_ENV[host]!;
  const own = voice.storedKeys?.().includes("tts:openai-compatible") ? voice.resolveKey("tts") : undefined;
  return { vendor: true, key: own ?? (env[named] || undefined) };
}

export type ProbeOutcome = "ok" | "key-rejected" | "unreachable";

const PROBE_TIMEOUT_MS = 5_000;

/** `GET {baseUrl}/models`: no audio, no charge. A refusal of the key is a
 *  401/403; a 404 or 405 only means the server has no such list. */
export async function probeModels(options: {
  baseUrl: string;
  key?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<ProbeOutcome> {
  const fetchFn = options.fetchFn ?? fetch;
  try {
    const response = await fetchFn(`${options.baseUrl.replace(/\/+$/, "")}/models`, {
      method: "GET",
      redirect: "manual",
      headers: options.key ? { authorization: `Bearer ${options.key}` } : {},
      signal: AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS),
    });
    void response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) return "key-rejected";
    if (response.status >= 500 || response.status === 429) return "unreachable";
    return "ok";
  } catch {
    return "unreachable";
  }
}

/** A short fingerprint of a key, so a result is forgotten when the key changes.
 *  Never shown, logged or returned. */
export const keyMark = (key: string | undefined): string =>
  key ? createHash("sha256").update(key).digest("hex").slice(0, 16) : "";

interface Outcome {
  signature: string;
  issue: VoiceIssue | null;
  at: number;
}

/** What the last run or probe of each role found, per endpoint and key. */
export function createVoiceHealth(now: () => number = Date.now) {
  const outcomes = new Map<VoiceRole, Outcome>();
  return {
    record(role: VoiceRole, signature: string, issue: VoiceIssue | null): void {
      outcomes.set(role, { signature, issue, at: now() });
    },
    issue(role: VoiceRole, signature: string): VoiceIssue | undefined {
      const found = outcomes.get(role);
      return found && found.signature === signature && found.issue ? found.issue : undefined;
    },
    /** When the role was last checked against this endpoint and key. */
    checkedAt(role: VoiceRole, signature: string): number | undefined {
      const found = outcomes.get(role);
      return found && found.signature === signature ? found.at : undefined;
    },
  };
}

/** What the guide asks of the server about the chosen services. */
export interface VoiceChecks {
  listenIssue(): VoiceIssue | undefined;
  speakIssue(): VoiceIssue | undefined;
  /** Words appear while the person speaks. */
  listenLive(): boolean;
  /** A free probe of the configured credential and endpoint; records its outcome. */
  check(role: VoiceRole, options?: { force?: boolean }): Promise<void>;
}
