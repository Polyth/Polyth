// Balances, budgets and plan windows of API-key providers, read with the keys
// the host's harness logins already hold (OpenCode's `auth.json`, then Pi's).
// A source with several stored keys moves to the next one on 401/403, and a
// key is only ever sent to the host its login belongs to.
import { createHash } from "node:crypto";
import type { QuotaSnapshot, QuotaWindow } from "@polyth/contracts";
import {
  numberValue,
  objectValue,
  providerLogins,
  readManagedCredential,
  stringValue,
  timestampValue,
  type QuotaRuntime,
} from "../opencodeAuth.ts";
import { mapProviderUsage, usageWindow, type ProviderUsageWindow } from "../ocWindows.ts";
import type { DiscoverableProvider } from "./adapters.ts";
import { vibeBudgetWindow } from "./vibe.ts";

interface KeySource {
  id: string;
  name: string;
  keys: () => string[];
  url: string;
  windows: (payload: Record<string, unknown>) => QuotaWindow[];
  /** Replaces the rejection message when a working key may lack this permission. */
  forbidden?: string;
}

const createKeySource = (runtime: QuotaRuntime, source: KeySource): DiscoverableProvider => ({
  id: source.id,
  isConfigured: () => source.keys().length > 0,
  credentialFingerprint() {
    const keys = source.keys();
    return keys.length ? createHash("sha256").update(keys.join("\n")).digest("hex") : null;
  },
  async fetch(signal): Promise<QuotaSnapshot> {
    const keys = source.keys();
    if (keys.length === 0) throw new Error(`${source.name} is not configured`);
    let forbidden = false;
    for (const key of keys) {
      let response: Response;
      try {
        response = await runtime.fetchImpl(source.url, {
          method: "GET",
          headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
          redirect: "error",
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new Error(`${source.name} usage request failed`);
      }
      if (response.status === 401 || response.status === 403) {
        forbidden ||= response.status === 403;
        continue;
      }
      if (!response.ok) throw new Error(`${source.name} usage API returned HTTP ${response.status}`);
      let payload: Record<string, unknown>;
      try {
        payload = objectValue(await response.json()) ?? {};
      } catch {
        throw new Error(`${source.name} usage API returned invalid JSON`);
      }
      const windows = source.windows(payload);
      if (windows.length === 0) throw new Error(`${source.name} usage data could not be parsed`);
      return {
        providerId: source.id,
        accountLabel: source.name,
        windows,
        fetchedAt: runtime.now(),
        stale: false,
      };
    }
    if (forbidden && source.forbidden) throw new Error(source.forbidden);
    throw Object.assign(new Error(`${source.name} authentication failed`), { code: "unauthorized" });
  },
});

/** Every stored key of the given auth entries, in alias order, without repeats. */
const logins = (runtime: QuotaRuntime, ...aliases: string[]) => (): string[] =>
  [...new Set(aliases.flatMap((alias) => providerLogins(runtime, alias)))];

const mapped = (windows: Record<string, ProviderUsageWindow>): QuotaWindow[] =>
  mapProviderUsage({ windows });

/** Money left on an account; a negative amount is money owed. An empty symbol
 *  is for a provider that does not say which currency it answers in. */
const moneyBalance = (amount: number, symbol: string): ProviderUsageWindow => usageWindow({
  used: 0,
  limit: Math.max(0, amount),
  unit: "currency",
  valueLabel: `${symbol}${Math.abs(amount).toFixed(2)} ${amount < 0 ? "owed" : "available"}`,
});

/** The `credits_balance` window of one amount, or no window without one. */
const creditsBalance = (value: unknown, symbol: string): QuotaWindow[] => {
  const amount = numberValue(value);
  return amount === null ? [] : mapped({ credits_balance: moneyBalance(amount, symbol) });
};

const createClinePass = (runtime: QuotaRuntime): DiscoverableProvider =>
  createKeySource(runtime, {
    id: "cline-pass",
    name: "ClinePass",
    keys: logins(runtime, "cline-pass"),
    url: "https://api.cline.bot/api/v1/users/me/plan/usage-limits",
    windows: (payload) => {
      const limits = objectValue(payload.data)?.limits;
      const windows: Record<string, ProviderUsageWindow> = {};
      for (const item of Array.isArray(limits) ? limits : []) {
        const limit = objectValue(item);
        const percent = numberValue(limit?.percentUsed);
        if (percent === null) continue;
        const kind = limit?.type === "five_hour" ? { id: "5h", seconds: 5 * 3600 }
          : limit?.type === "weekly" ? { id: "weekly", seconds: 7 * 86400 }
            : limit?.type === "monthly" ? { id: "monthly", seconds: null }
              : null;
        if (!kind) continue;
        windows[kind.id] = usageWindow({
          usedPercent: percent,
          windowSeconds: kind.seconds,
          resetAt: timestampValue(limit?.resetsAt),
        });
      }
      return mapped(windows);
    },
  });

/** Charm's published price of one Hypercredit. */
const HYPERCREDIT_USD = 0.05;

const createHyper = (runtime: QuotaRuntime): DiscoverableProvider =>
  createKeySource(runtime, {
    id: "hyper",
    name: "Charm Hyper",
    keys: logins(runtime, "hyper"),
    url: "https://hyper.charm.land/v1/credits",
    windows: (payload) => {
      const credits = numberValue(payload.balance);
      if (credits === null) return [];
      return mapped({
        credits_balance: moneyBalance(credits * HYPERCREDIT_USD, "$"),
        credits: usageWindow({
          used: 0,
          limit: Math.max(0, credits),
          unit: "requests",
          valueLabel: `${Math.round(credits * 100) / 100} credits`,
        }),
      });
    },
  });

const createDeepInfra = (runtime: QuotaRuntime): DiscoverableProvider =>
  createKeySource(runtime, {
    id: "deepinfra",
    name: "DeepInfra",
    keys: logins(runtime, "deepinfra", "deep-infra", "deep_infra"),
    url: "https://api.deepinfra.com/v1/me?checklist=true",
    windows: (payload) => {
      // DeepInfra's schema: a negative `stripe_balance` is funds ready to
      // spend, a positive one is money owed.
      const stripe = numberValue(objectValue(payload.checklist)?.stripe_balance);
      return creditsBalance(stripe === null ? null : 0 - stripe, "$");
    },
  });

/** ZenMux answers this only to a management key, which no harness login holds. */
const createZenMux = (runtime: QuotaRuntime): DiscoverableProvider =>
  createKeySource(runtime, {
    id: "zenmux",
    name: "ZenMux",
    keys: () => [...new Set([
      stringValue(runtime.env.ZENMUX_MANAGEMENT_API_KEY),
      stringValue(readManagedCredential(runtime, "zenmux")?.managementApiKey),
    ].filter((key): key is string => key !== null))],
    url: "https://zenmux.ai/api/v1/management/payg/balance",
    windows: (payload) => creditsBalance(objectValue(payload.data)?.total_credits, "$"),
  });

/** Moonshot's platform accounts are regional: separate keys, hosts and currencies. */
const createMoonshot = (runtime: QuotaRuntime, china: boolean): DiscoverableProvider => {
  const symbol = china ? "¥" : "$";
  return createKeySource(runtime, {
    id: china ? "moonshot-cn" : "moonshot",
    name: china ? "Moonshot (CN)" : "Moonshot (Global)",
    keys: logins(runtime, china ? "moonshotai-cn" : "moonshotai"),
    url: `https://api.moonshot.${china ? "cn" : "ai"}/v1/users/me/balance`,
    windows: (payload) => {
      const data = objectValue(payload.data);
      const windows: Record<string, ProviderUsageWindow> = {};
      for (const [id, field] of [
        ["credits_balance", "available_balance"],
        ["voucher_balance", "voucher_balance"],
        ["cash_balance", "cash_balance"],
      ] as const) {
        const amount = numberValue(data?.[field]);
        if (amount !== null) windows[id] = moneyBalance(amount, symbol);
      }
      return windows.credits_balance ? mapped(windows) : [];
    },
  });
};

/** La Plateforme API spend. The same answer's Vibe Code budget belongs to the
 *  `vibe` source and is never shown here. */
const createMistral = (runtime: QuotaRuntime): DiscoverableProvider =>
  createKeySource(runtime, {
    id: "mistral",
    name: "Mistral API",
    keys: logins(runtime, "mistral"),
    url: "https://api.mistral.ai/v1/billing/budget",
    forbidden: "This Mistral key may not read the organization's API budget (HTTP 403); an admin can grant usage access",
    windows: (payload) => {
      // Both budgets share one shape, so the Vibe parser reads this one too.
      const window = vibeBudgetWindow({ vibe_budget: payload.api_budget }, null);
      return window
        ? [{ ...window, id: "api_budget", label: window.label.replace(/^Monthly budget/, "API budget") }]
        : [];
    },
  });

/** SiliconFlow's user record names no currency, so none is shown. */
const createSiliconFlow = (runtime: QuotaRuntime, china: boolean): DiscoverableProvider => {
  const id = china ? "siliconflow-cn" : "siliconflow";
  return createKeySource(runtime, {
    id,
    name: china ? "SiliconFlow (CN)" : "SiliconFlow",
    keys: logins(runtime, id),
    url: `https://api.siliconflow.${china ? "cn" : "com"}/v1/user/info`,
    windows: (payload) => creditsBalance(objectValue(payload.data)?.totalBalance, ""),
  });
};

const createVercel = (runtime: QuotaRuntime): DiscoverableProvider =>
  createKeySource(runtime, {
    id: "vercel",
    name: "Vercel AI Gateway",
    keys: logins(runtime, "vercel", "vercel-ai-gateway"),
    url: "https://ai-gateway.vercel.sh/v1/credits",
    windows: (payload) => creditsBalance(payload.balance, "$"),
  });

export const createBalanceSources = (runtime: QuotaRuntime): DiscoverableProvider[] => [
  createClinePass(runtime),
  createHyper(runtime),
  createDeepInfra(runtime),
  createZenMux(runtime),
  createMoonshot(runtime, false),
  createMoonshot(runtime, true),
  createMistral(runtime),
  createSiliconFlow(runtime, false),
  createSiliconFlow(runtime, true),
  createVercel(runtime),
];
