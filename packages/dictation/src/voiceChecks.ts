// The server's answer to "can the chosen listening / speaking service work
// now?": what is known without a call (a key held for the right host, a model
// downloaded, a region) plus what the last run or free probe found out.
import { localModelFor } from "./localModels.ts";
import type { DictationProviderId } from "./providers.ts";
import { ttsProviderInfo } from "./ttsCatalog.ts";
import {
  createVoiceHealth,
  endpointHost,
  keyMark,
  listenEndpointKey,
  probeModels,
  speakEndpointKey,
  type VoiceChecks,
  type VoiceIssue,
  type VoiceRole,
} from "./voiceHealth.ts";
import { isAzureSpeechRegion } from "./azureRegions.ts";

const KEYED = new Set<string>(["elevenlabs", "wispr", "deepgram", "openai-live", "openai-transcribe", "speechmatics", "soniox", "azure"]);
const FRESH_MS = 30_000;

interface ChecksVoice {
  get(): {
    stt: { baseUrl: string };
    tts: { provider?: string; baseUrl: string; region?: string };
    dictation: { provider: DictationProviderId; apiKeyEnv: string; localModel: string; region?: string };
  };
  storedKeys?(): string[];
  resolveKey(section: "stt" | "tts" | "dictation"): string | undefined;
  resolveTtsSecret?(): string | undefined;
  resolveDictationProviderKey(provider: DictationProviderId): string | undefined;
}

export interface VoiceChecksOptions {
  voice: ChecksVoice;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  now?: () => number;
  /** A provider another package registered, and whether it can run. */
  extensionReady?: (id: DictationProviderId) => boolean;
  localModelInstalled?: (id: string) => boolean;
  localRuntimeInstalled?: () => boolean;
  /** Whether the engine the server would use right now hears words as they are spoken. */
  live?: () => boolean;
}

export interface FailureEvidence {
  status?: number;
  code?: string;
}

export interface VoiceChecksHandle extends VoiceChecks {
  /** A run of the chosen service failed: remember a refusal or a dead network. */
  failed(role: VoiceRole, evidence: FailureEvidence): void;
}

export function createVoiceChecks(options: VoiceChecksOptions): VoiceChecksHandle {
  const { voice } = options;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const health = createVoiceHealth(now);
  const inFlight = new Map<VoiceRole, Promise<void>>();

  const signature = (role: VoiceRole): string => {
    const settings = voice.get();
    if (role === "listen") {
      const provider = settings.dictation.provider;
      return provider === "openai-compatible"
        ? `${provider}|${settings.stt.baseUrl}|${keyMark(listenEndpointKey(voice, env).key)}`
        : `${provider}|${keyMark(voice.resolveDictationProviderKey(provider))}`;
    }
    const provider = settings.tts.provider ?? "openai-compatible";
    return provider === "openai-compatible"
      ? `tts|${provider}|${settings.tts.baseUrl}|${keyMark(speakEndpointKey(voice, env).key)}`
      : `tts|${provider}|${keyMark(voice.resolveKey("tts"))}`;
  };

  const listenKnown = (): VoiceIssue | undefined => {
    const settings = voice.get();
    const id = settings.dictation.provider;
    if (options.extensionReady?.(id)) return undefined;
    if (KEYED.has(id)) {
      if (!voice.resolveDictationProviderKey(id)) return "needs-key";
      if (id === "azure" && !isAzureSpeechRegion(settings.dictation.region)) return "needs-region";
      return undefined;
    }
    if (id === "openai-compatible") {
      if (!settings.stt.baseUrl) return undefined;
      const { vendor, key } = listenEndpointKey(voice, env);
      return vendor && !key ? "needs-key" : undefined;
    }
    if (id === "local-nemotron" || id === "local-parakeet") {
      const model = localModelFor(id, settings.dictation.localModel);
      return !model || !options.localModelInstalled?.(model.id) || !options.localRuntimeInstalled?.() ? "needs-download" : undefined;
    }
    return undefined;
  };

  const speakKnown = (): VoiceIssue | undefined => {
    const settings = voice.get();
    const id = (settings.tts.provider ?? "openai-compatible") as Parameters<typeof ttsProviderInfo>[0];
    const info = ttsProviderInfo(id);
    if (id === "openai-compatible") {
      if (!settings.tts.baseUrl) return undefined;
      const { vendor, key } = speakEndpointKey(voice, env);
      return vendor && !key ? "needs-key" : undefined;
    }
    if (info.needsBaseUrl) return undefined;
    if (!voice.resolveKey("tts") || (info.needsSecret && !voice.resolveTtsSecret?.())) return "needs-key";
    return undefined;
  };

  const probe = async (role: VoiceRole): Promise<void> => {
    const settings = voice.get();
    const target = role === "listen"
      ? settings.dictation.provider === "openai-compatible"
        ? { baseUrl: settings.stt.baseUrl, ...listenEndpointKey(voice, env) }
        : null
      : (settings.tts.provider ?? "openai-compatible") === "openai-compatible"
        ? { baseUrl: settings.tts.baseUrl, ...speakEndpointKey(voice, env) }
        : null;
    // No free call is known for the other services, and a missing key is
    // reported without asking anyone.
    if (!target || !endpointHost(target.baseUrl) || (target.vendor && !target.key)) return;
    const mark = signature(role);
    const outcome = await probeModels({
      baseUrl: target.baseUrl,
      ...(target.key ? { key: target.key } : {}),
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    });
    health.record(role, mark, outcome === "ok" ? null : outcome);
  };

  return {
    listenIssue: () => listenKnown() ?? health.issue("listen", signature("listen")),
    speakIssue: () => speakKnown() ?? health.issue("speak", signature("speak")),
    listenLive: () => options.live?.() ?? true,
    check(role, request = {}) {
      const running = inFlight.get(role);
      if (running) return running;
      const mark = signature(role);
      const last = health.checkedAt(role, mark);
      if (!request.force && last !== undefined && now() - last < FRESH_MS) return Promise.resolve();
      const task = probe(role).finally(() => inFlight.delete(role));
      inFlight.set(role, task);
      return task;
    },
    failed(role, evidence) {
      const issue: VoiceIssue | null = evidence.status === 401 || evidence.status === 403 || evidence.code === "invalid_credentials"
        ? "key-rejected"
        : evidence.code === "network_error" ? "unreachable" : null;
      if (issue) health.record(role, signature(role), issue);
    },
  };
}
