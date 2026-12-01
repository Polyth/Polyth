import assert from "node:assert/strict";
import test from "node:test";
import { canonicalModelSource } from "../src/limitSources.ts";
import { createUsageLimitService } from "../src/limits.ts";
import { displayProvider } from "../src/providerIdentity.ts";
import {
  builtInQuotaProviderIds,
  discoverQuotaProviders,
  type QuotaDiscoveryOptions,
} from "../src/providers/index.ts";

const OPENCODE = "/stores/opencode.json";
const PI = "/stores/pi.json";
const NOW = Date.UTC(2026, 10, 30, 12); // a Monday

interface Call { url: string; authorization: string | null }

const missing = (): never => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); };

const setup = (
  files: Record<string, unknown>,
  answer: (url: string, key: string) => unknown,
  extra: QuotaDiscoveryOptions = {},
) => {
  const calls: Call[] = [];
  const opts: QuotaDiscoveryOptions = {
    env: { PATH: "" },
    homedir: "/unused",
    now: () => NOW,
    readAuth: () => (files[OPENCODE] ?? {}) as Record<string, Record<string, unknown>>,
    readFile: (path) => path in files ? JSON.stringify(files[path]) : missing(),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization");
      calls.push({ url: String(input), authorization });
      const body = answer(String(input), (authorization ?? "").replace("Bearer ", ""));
      if (typeof body === "number") return new Response("", { status: body });
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }) as typeof fetch,
    paths: { authFile: OPENCODE, authFiles: [OPENCODE, PI], managedDataDir: "/managed" },
    ...extra,
  };
  const providers = discoverQuotaProviders(opts);
  const read = (id: string) => {
    const found = providers.find((provider) => provider.id === id);
    assert.ok(found, `${id} is not configured`);
    return found.fetch(new AbortController().signal);
  };
  return { calls, providers, read };
};

const login = (id: string, key = `${id}-key`) => ({ [OPENCODE]: { [id]: { type: "api", key } } });

const summary = (windows: { id: string; label: string; used: number; limit: number; unit: string }[]) =>
  windows.map(({ id, label, used, limit, unit }) => ({ id, label, used, limit, unit }));

const NEW_IDS = [
  "cline-pass", "hyper", "deepinfra", "zenmux", "moonshot", "moonshot-cn",
  "mistral", "siliconflow", "siliconflow-cn", "vercel",
];

test("new sources are built in, named, and silent without a login", () => {
  const ids = builtInQuotaProviderIds({ env: {}, homedir: "/unused", readFile: missing });
  for (const id of NEW_IDS) assert.ok(ids.includes(id), id);
  assert.equal(setup({}, () => ({})).providers.length, 0);
  assert.equal(displayProvider("cline-pass"), "ClinePass");
  assert.equal(displayProvider("moonshotai-cn"), "Moonshot (CN)");
  assert.equal(canonicalModelSource("moonshotai"), "moonshot");
  assert.equal(canonicalModelSource("moonshotai-cn"), "moonshot-cn");
  assert.equal(canonicalModelSource("vercel-ai-gateway"), "vercel");
});

test("a rejected key gives way to the next stored login", async () => {
  const files = { ...login("hyper", "stale"), [PI]: { hyper: { key: "working" } } };
  const run = setup(files, (_url, key) => key === "stale" ? 401 : { balance: 100 });
  await run.read("hyper");
  assert.deepEqual(run.calls.map((call) => call.authorization), ["Bearer stale", "Bearer working"]);

  const rejected = setup(files, () => 403);
  await assert.rejects(rejected.read("hyper"), (error: Error & { code?: string }) => {
    assert.equal(error.code, "unauthorized");
    assert.doesNotMatch(error.message, /stale|working/);
    return true;
  });
  assert.equal(rejected.calls.length, 2);
});

test("a server error is reported without trying another key", async () => {
  const files = { ...login("hyper", "first"), [PI]: { hyper: { key: "second" } } };
  const run = setup(files, () => 500);
  await assert.rejects(run.read("hyper"), /HTTP 500/);
  assert.equal(run.calls.length, 1);
});

test("ClinePass maps its three plan windows", async () => {
  const run = setup(login("cline-pass"), () => ({
    data: {
      limits: [
        { type: "five_hour", percentUsed: 12.5, resetsAt: "2026-11-30T15:00:00Z" },
        { type: "weekly", percentUsed: 40, resetsAt: "2026-12-07T00:00:00Z" },
        { type: "monthly", percentUsed: 5 },
        { type: "unknown", percentUsed: 90 },
        { type: "weekly" },
      ],
    },
  }));
  const { windows } = await run.read("cline-pass");
  assert.deepEqual(run.calls, [{
    url: "https://api.cline.bot/api/v1/users/me/plan/usage-limits",
    authorization: "Bearer cline-pass-key",
  }]);
  assert.deepEqual(windows.map((w) => [w.id, w.used, w.periodMs]), [
    ["5h", 12.5, 18_000_000],
    ["weekly", 40, 604_800_000],
    ["monthly", 5, undefined],
  ]);
  assert.equal(windows[0]?.resetsAt, Date.parse("2026-11-30T15:00:00Z"));
});

test("Hyper shows its credits and their dollar value", async () => {
  const run = setup(login("hyper"), () => ({ balance: 100 }));
  const { windows } = await run.read("hyper");
  assert.equal(run.calls[0]?.url, "https://hyper.charm.land/v1/credits");
  assert.deepEqual(summary(windows), [
    { id: "credits_balance", label: "Credits balance · $5.00 available", used: 0, limit: 5, unit: "currency" },
    { id: "credits", label: "Credits · 100 credits", used: 0, limit: 100, unit: "requests" },
  ]);
});

test("DeepInfra reads a negative Stripe balance as funds and a positive one as debt", async () => {
  for (const [stripe, label, limit] of [
    [-7.5, "Credits balance · $7.50 available", 7.5],
    [3, "Credits balance · $3.00 owed", 0],
    [0, "Credits balance · $0.00 available", 0],
  ] as const) {
    const run = setup(login("deep_infra"), () => ({ checklist: { stripe_balance: stripe } }));
    const { windows } = await run.read("deepinfra");
    assert.equal(run.calls[0]?.url, "https://api.deepinfra.com/v1/me?checklist=true");
    assert.deepEqual(summary(windows), [{ id: "credits_balance", label, used: 0, limit, unit: "currency" }]);
  }
  await assert.rejects(setup(login("deepinfra"), () => ({ checklist: null })).read("deepinfra"), /could not be parsed/);
});

test("ZenMux uses only a management key, from the environment or the managed file", async () => {
  const body = { success: true, data: { currency: "usd", total_credits: 482.74 } };
  const fromEnv = setup({}, () => body, { env: { PATH: "", ZENMUX_MANAGEMENT_API_KEY: "env-key" } });
  const { windows } = await fromEnv.read("zenmux");
  assert.deepEqual(fromEnv.calls, [{
    url: "https://zenmux.ai/api/v1/management/payg/balance",
    authorization: "Bearer env-key",
  }]);
  assert.equal(windows[0]?.label, "Credits balance · $482.74 available");

  const fromFile = setup({ "/managed/quota/zenmux.json": { managementApiKey: "file-key" } }, () => body);
  await fromFile.read("zenmux");
  assert.equal(fromFile.calls[0]?.authorization, "Bearer file-key");

  assert.equal(setup(login("zenmux"), () => body).providers.some((p) => p.id === "zenmux"), false);
});

test("each Moonshot key goes only to its own region", async () => {
  const files = { [OPENCODE]: { moonshotai: { key: "global" }, "moonshotai-cn": { key: "china" } } };
  const run = setup(files, () => ({
    code: 0,
    data: { available_balance: 49.5, voucher_balance: 50, cash_balance: -0.5 },
  }));
  const global = await run.read("moonshot");
  const china = await run.read("moonshot-cn");
  assert.deepEqual(run.calls, [
    { url: "https://api.moonshot.ai/v1/users/me/balance", authorization: "Bearer global" },
    { url: "https://api.moonshot.cn/v1/users/me/balance", authorization: "Bearer china" },
  ]);
  assert.deepEqual(global.windows.map((w) => [w.id, w.limit]), [
    ["credits_balance", 49.5], ["voucher_balance", 50], ["cash_balance", 0],
  ]);
  assert.match(global.windows[2]?.label ?? "", /\$0\.50 owed/);
  assert.match(china.windows[0]?.label ?? "", /¥49\.50 available/);
});

test("Mistral shows the API budget and never the Vibe budget", async () => {
  const vibe = { initial_budget: 20, usage_percentage: 99, currency: "EUR", payg_enabled: true };
  const run = setup(login("mistral"), () => ({
    vibe_budget: vibe,
    api_budget: { initial_budget: 100, usage_percentage: 25, currency: "EUR", reset_at: "2026-12-01T00:00:00Z" },
  }));
  const { windows } = await run.read("mistral");
  assert.equal(run.calls[0]?.url, "https://api.mistral.ai/v1/billing/budget");
  assert.deepEqual(summary(windows), [{
    id: "api_budget",
    label: "API budget · €75.00 left · €25.00 spent",
    used: 25,
    limit: 100,
    unit: "percent",
  }]);
  assert.equal(windows[0]?.resetsAt, Date.parse("2026-12-01T00:00:00Z"));
  await assert.rejects(setup(login("mistral"), () => ({ vibe_budget: vibe })).read("mistral"), /could not be parsed/);
  await assert.rejects(setup(login("mistral"), () => 403).read("mistral"), /may not read/);
});

test("SiliconFlow and Vercel report their balances", async () => {
  const files = {
    [OPENCODE]: { siliconflow: { key: "sf" }, "siliconflow-cn": { key: "sf-cn" } },
    [PI]: { "vercel-ai-gateway": { key: "vg" } },
  };
  const run = setup(files, (url) => url.includes("vercel")
    ? { balance: "95.50", total_used: "4.50" }
    : { data: { balance: "0.88", chargeBalance: "88.00", totalBalance: "88.88" } });
  const global = await run.read("siliconflow");
  await run.read("siliconflow-cn");
  const vercel = await run.read("vercel");
  assert.deepEqual(run.calls, [
    { url: "https://api.siliconflow.com/v1/user/info", authorization: "Bearer sf" },
    { url: "https://api.siliconflow.cn/v1/user/info", authorization: "Bearer sf-cn" },
    { url: "https://ai-gateway.vercel.sh/v1/credits", authorization: "Bearer vg" },
  ]);
  assert.equal(global.windows[0]?.label, "Credits balance · 88.88 available");
  assert.equal(vercel.windows[0]?.label, "Credits balance · $95.50 available");
});

test("the Limits service lists a balance-only source as a balance", async () => {
  const run = setup(login("hyper"), () => ({ balance: 100 }));
  const service = createUsageLimitService();
  service.register(run.providers.find((p) => p.id === "hyper")!);
  const snapshot = await service.refresh("hyper");
  assert.deepEqual(snapshot.windows, []);
  assert.deepEqual(snapshot.balances.map((b) => b.id), ["credits_balance", "credits"]);
});

const openRouter = (key: unknown) => setup(login("openrouter"), (url) =>
  url.endsWith("/key") ? key : { data: { total_credits: 100, total_usage: 25 } });

test("OpenRouter adds the key's renewing spending cap beside the credits", async () => {
  for (const [reset, resetAt, periodMs] of [
    ["daily", Date.UTC(2026, 11, 1), 86_400_000],
    ["weekly", Date.UTC(2026, 11, 7), 604_800_000],
    ["monthly", Date.UTC(2026, 11, 1), 30 * 86_400_000],
  ] as const) {
    const { windows } = await openRouter({ data: { limit: 30, limit_remaining: 25, limit_reset: reset } })
      .read("openrouter");
    assert.deepEqual(windows.map((w) => w.id), ["credits", `key_${reset}`]);
    assert.deepEqual(
      [windows[1]?.used, windows[1]?.limit, windows[1]?.resetsAt, windows[1]?.periodMs],
      [5, 30, resetAt, periodMs],
    );
  }
  const { windows } = await openRouter({ data: { limit: 30, limit_reset: "weekly", usage_weekly: 3 } })
    .read("openrouter");
  assert.equal(windows[1]?.used, 3);
});

test("OpenRouter keeps the credits when the key has no renewing cap or cannot be read", async () => {
  for (const key of [500, 403, { data: { limit: null, limit_reset: null } }, { data: { limit: 30, limit_reset: null } }]) {
    const { windows } = await openRouter(key).read("openrouter");
    assert.deepEqual(windows.map((w) => w.id), ["credits"]);
  }
});
