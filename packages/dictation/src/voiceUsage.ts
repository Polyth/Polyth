// What is left of a vendor's allowance, read from the vendor's own API.
//
// A reader fixes everything that matters in the code: the key it uses (the one
// the voice settings already resolve for a provider in use), the address it
// calls and the few numbers it takes from the answer. The catalog only names a
// reader. Nothing a vendor wrote (body, error text, ids) leaves this module.
//
// Vendors without a reader, as their API references stood on 2026-11-29:
// - Azure Speech: consumption is in the Azure management and Monitor APIs,
//   which take Entra credentials, not a Speech key.
// - Cartesia: `/balance` and `/usage/credits` take an admin key only
//   (https://docs.cartesia.ai/api-reference/usage/balance).
// - OpenAI: costs and usage take an admin key only
//   (https://developers.openai.com/api/docs/guides/admin-apis).
// - Speechmatics: `/v2/usage` takes the ordinary key but counts batch jobs
//   only, so it would show nothing for live dictation
//   (https://docs.speechmatics.com/administration/usage).
// - Groq and Google Cloud Text-to-Speech: no endpoint for a service API key was
//   found; Groq reports limits only in the headers of a transcription or
//   completion call (https://console.groq.com/docs/rate-limits).

import { createHash } from "node:crypto";
import type { DictationProviderId } from "./providers.ts";
import type { VoiceUsageReaderName } from "./voiceCatalog.ts";
import type { VoiceUsageView } from "./voiceGuide.ts";

const CACHE_MS = 10 * 60_000;
const TIMEOUT_MS = 6_000;

type Counted = Extract<VoiceUsageView, { state: "ok" }>;
type Reading = Omit<Counted, "vendor" | "state" | "fetchedAt">;

/** An answer without the vendor id the route adds. */
export type VoiceUsageResult = Omit<Counted, "vendor"> | { state: "none" | "no-key" | "failed" };

/** The part of the voice settings service a reader may use. */
export interface VoiceUsageKeys {
  get(): { tts: { provider?: string } };
  resolveKey(section: "tts"): string | undefined;
  resolveDictationProviderKey(provider: DictationProviderId): string | undefined;
}

/** `null`: the answer holds nothing to show. A throw is a failure. */
type Ask = (url: string, headers: Record<string, string>) => Promise<unknown>;

interface Reader {
  key(keys: VoiceUsageKeys): string | undefined;
  read(key: string, ask: Ask, now: number): Promise<Reading | null>;
}

/** The vendor refused this key the reading; the key itself may well work. */
class NotAllowed extends Error {}

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("unexpected answer");
  return value as Record<string, unknown>;
};

const list = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new Error("unexpected answer");
  return value;
};

const amount = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("unexpected answer");
  return value;
};

const count = (value: unknown): number => {
  const result = amount(value);
  if (result < 0) throw new Error("unexpected answer");
  return result;
};

const DEEPGRAM_UNITS: Readonly<Record<string, "usd" | "hours">> = { usd: "usd", hour: "hours", hours: "hours" };
const PROJECT_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

const isoSecond = (time: number): string => new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");

const READERS: Record<VoiceUsageReaderName, Reader> = {
  // https://elevenlabs.io/docs/api-reference/user/subscription/get
  // A restricted key needs "User: Read".
  elevenlabs: {
    key: (keys) => keys.resolveDictationProviderKey("elevenlabs")
      ?? (keys.get().tts.provider === "elevenlabs" ? keys.resolveKey("tts") : undefined),
    async read(key, ask) {
      const body = record(await ask("https://api.elevenlabs.io/v1/user/subscription", { "xi-api-key": key }));
      const used = count(body.character_count);
      const limit = count(body.character_limit);
      const reset = body.next_character_count_reset_unix;
      return {
        kind: "allowance",
        used,
        limit,
        remaining: Math.max(0, limit - used),
        unit: "credits",
        ...(typeof reset === "number" && Number.isFinite(reset) && reset > 0 ? { resetsAt: reset * 1000 } : {}),
      };
    },
  },
  // https://developers.deepgram.com/reference/manage/projects/list
  // https://developers.deepgram.com/reference/manage/billing/list
  // Balances need `billing:read`, which Owner and Admin keys have and Member
  // keys do not: https://developers.deepgram.com/guides/deep-dives/working-with-roles
  deepgram: {
    key: (keys) => keys.resolveDictationProviderKey("deepgram"),
    async read(key, ask) {
      const headers = { authorization: `Token ${key}` };
      const projects = list(record(await ask("https://api.deepgram.com/v1/projects", headers)).projects);
      // A key belongs to one project; with several, none is "the" balance.
      if (projects.length !== 1) return null;
      const id = record(projects[0]).project_id;
      if (typeof id !== "string" || !PROJECT_ID_PATTERN.test(id)) throw new Error("unexpected answer");
      const balances = list(record(await ask(`https://api.deepgram.com/v1/projects/${id}/balances`, headers)).balances)
        .map((entry) => {
          const { amount: value, units } = record(entry);
          const name = typeof units === "string" ? units.toLowerCase() : "";
          const unit = Object.hasOwn(DEEPGRAM_UNITS, name) ? DEEPGRAM_UNITS[name] : undefined;
          if (!unit) throw new Error("unexpected answer");
          return { value: amount(value), unit };
        });
      const unit = balances[0]?.unit;
      // Nothing prepaid, or money and hours side by side: no single figure.
      if (!unit || balances.some((entry) => entry.unit !== unit)) return null;
      return { kind: "balance", remaining: balances.reduce((sum, entry) => sum + entry.value, 0), unit };
    },
  },
  // https://docs.soniox.com/api-reference/other/get_usage_summary
  // A project key with "Usage and limits". The prepaid balance is behind an
  // organization key, so this is what the project spent this month (UTC).
  soniox: {
    key: (keys) => keys.resolveDictationProviderKey("soniox"),
    async read(key, ask, now) {
      const date = new Date(now);
      const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
      // The end is exclusive and must be after the start.
      const query = new URLSearchParams({ start_time: isoSecond(start), end_time: isoSecond(Math.max(now, start + 1000)) });
      const body = record(await ask(`https://api.soniox.com/v1/usage/summary?${query}`, { authorization: `Bearer ${key}` }));
      const cost = record(body.total).total_cost_usd;
      if (typeof cost !== "string" || !/^\d{1,12}(?:\.\d{1,20})?$/.test(cost)) throw new Error("unexpected answer");
      return { kind: "spend", used: Number(cost), unit: "usd" };
    },
  },
};

export interface VoiceUsageOptions {
  keys: VoiceUsageKeys;
  fetchFn?: typeof fetch;
  now?: () => number;
  /** Deadline for one reading, however many requests it takes. */
  timeoutMs?: number;
}

export interface VoiceUsage {
  /** Never rejects: whatever went wrong is a state. */
  read(name: VoiceUsageReaderName): Promise<VoiceUsageResult>;
}

export function createVoiceUsage(options: VoiceUsageOptions): VoiceUsage {
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  // `owner` is a digest of the key an answer belongs to: another key never
  // sees it, and the key itself is not kept.
  const cache = new Map<VoiceUsageReaderName, { owner: string; at: number; result: VoiceUsageResult }>();
  const pending = new Map<VoiceUsageReaderName, Promise<unknown>>();

  const ask = async (reader: Reader, key: string): Promise<VoiceUsageResult> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const reading = await reader.read(key, async (url, headers) => {
        const response = await fetchFn(url, { method: "GET", headers, redirect: "error", signal: controller.signal });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw response.status === 403 ? new NotAllowed() : new Error("refused");
        }
        return response.json();
      }, now());
      return reading ? { state: "ok", ...reading, fetchedAt: now() } : { state: "none" };
    } catch (error) {
      return { state: error instanceof NotAllowed ? "none" : "failed" };
    } finally {
      clearTimeout(timer);
    }
  };

  const read = async (name: VoiceUsageReaderName): Promise<VoiceUsageResult> => {
    const reader = READERS[name];
    // One call to a vendor at a time; whoever waited then looks at the cache.
    for (let running = pending.get(name); running; running = pending.get(name)) await running;
    const key = reader.key(options.keys);
    if (!key) return { state: "no-key" };
    const owner = createHash("sha256").update(key).digest("hex");
    const hit = cache.get(name);
    if (hit && hit.owner === owner && now() - hit.at < CACHE_MS) return hit.result;
    const running = ask(reader, key).then((result) => {
      cache.set(name, { owner, at: now(), result });
      return result;
    }).finally(() => pending.delete(name));
    pending.set(name, running);
    return running;
  };

  return {
    // A settings service that throws is a failure like any other.
    read: (name) => read(name).catch((): VoiceUsageResult => ({ state: "failed" })),
  };
}
