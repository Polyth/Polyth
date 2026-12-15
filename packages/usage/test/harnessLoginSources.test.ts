import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessProvider } from "@polyth/contracts";
import {
  createHarnessAccountLimits,
  createHttpQuotaProvider,
  createLimitSourceRegistry,
  createUsageLimitService,
  discoverQuotaProviders,
  listConfiguredQuotaProviders,
  parseQuotaProviderSpec,
  parseQuotaProviderSpecs,
  type QuotaDiscoveryOptions,
  type QuotaProvider,
} from "@polyth/usage";

const HOME = "/home/person";
const jwt = (claims: Record<string, unknown>): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const inHours = (hours: number) => Math.floor((Date.now() + hours * 3_600_000) / 1000);

/** Fixture files by absolute path; every other path is missing. */
const files = (entries: Record<string, unknown>) => (path: string): string => {
  if (!(path in entries)) throw Object.assign(new Error(`missing ${path}`), { code: "ENOENT" });
  const value = entries[path];
  return typeof value === "string" ? value : JSON.stringify(value);
};

interface Seen { url: string; init: RequestInit }
const recorder = (answer: (url: string, init: RequestInit) => Response) => {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    seen.push({ url, init });
    return answer(url, init);
  }) as typeof fetch;
  return { seen, fetchImpl };
};
const header = (init: RequestInit, name: string): string | undefined =>
  (init.headers as Record<string, string> | undefined)?.[name];
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const signal = () => new AbortController().signal;
const byId = (providers: QuotaProvider[], id: string) => {
  const found = providers.find((provider) => provider.id === id);
  assert.ok(found, `expected ${id}`);
  return found;
};

const cursorAnswer = (url: string) => {
  if (url.endsWith("/GetCurrentPeriodUsage")) {
    return json({ planUsage: { totalSpend: 500, limit: 2000 }, billingCycleEnd: String(Date.now() + 86_400_000) });
  }
  if (url.endsWith("/GetPlanInfo")) return json({ planInfo: { planName: "Pro" } });
  return json({});
};

test("the Cursor source reads the Cursor Agent login under XDG_CONFIG_HOME", async () => {
  const access = jwt({ exp: inHours(24) });
  const { seen, fetchImpl } = recorder(cursorAnswer);
  const opts: QuotaDiscoveryOptions = {
    env: { XDG_CONFIG_HOME: "/xdg" },
    homedir: HOME,
    readAuth: () => ({}),
    fetchImpl,
    readFile: files({ "/xdg/cursor/auth.json": { accessToken: access, refreshToken: jwt({ exp: inHours(9000) }) } }),
    writeManagedCredential: () => assert.fail("a CLI login is never copied into Polyth's store"),
  };
  assert.ok(listConfiguredQuotaProviders(opts).includes("cursor"));
  const snapshot = await byId(discoverQuotaProviders(opts), "cursor").fetch(signal());
  assert.equal(snapshot.accountLabel, "Cursor Pro");
  assert.equal(header(seen[0]!.init, "Authorization"), `Bearer ${access}`);
});

test("an expired Cursor Agent token is refreshed in memory, never written to the CLI's file", async () => {
  const refresh = jwt({ exp: inHours(9000) });
  const minted = jwt({ exp: inHours(24) });
  let refreshes = 0;
  const { seen, fetchImpl } = recorder((url, init) => {
    if (url.endsWith("/oauth/token")) {
      refreshes += 1;
      assert.equal(JSON.parse(String(init.body)).refresh_token, refresh);
      return json({ access_token: minted });
    }
    return cursorAnswer(url);
  });
  const opts: QuotaDiscoveryOptions = {
    env: {},
    homedir: HOME,
    readAuth: () => ({}),
    fetchImpl,
    readFile: files({ [join(HOME, ".config/cursor/auth.json")]: { accessToken: jwt({ exp: inHours(-1) }), refreshToken: refresh } }),
    writeManagedCredential: () => assert.fail("a CLI login is never copied into Polyth's store"),
  };
  const cursor = byId(discoverQuotaProviders(opts), "cursor");
  await cursor.fetch(signal());
  await cursor.fetch(signal());
  assert.equal(refreshes, 1, "the minted token is reused while it is valid");
  assert.ok(seen.filter((call) => call.url.includes("DashboardService")).every((call) => header(call.init, "Authorization") === `Bearer ${minted}`));
});

test("the xAI source reads the Grok CLI login and skips an API-key entry", async () => {
  const access = jwt({ exp: inHours(5) });
  const { seen, fetchImpl } = recorder(() => new Response(new Uint8Array([0, 0, 0, 0, 0]), { status: 200, headers: { "grpc-status": "0" } }));
  const opts: QuotaDiscoveryOptions = {
    env: { GROK_HOME: "/grok" },
    homedir: HOME,
    readAuth: () => ({}),
    fetchImpl,
    readFile: files({
      "/grok/auth.json": {
        "https://other.example::client": { key: "xai-plain-api-key", auth_mode: "api_key" },
        "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": { key: access, auth_mode: "oidc", oidc_issuer: "https://auth.x.ai" },
      },
    }),
  };
  assert.ok(listConfiguredQuotaProviders(opts).includes("xai"));
  await assert.rejects(byId(discoverQuotaProviders(opts), "xai").fetch(signal()), /no usable current-period usage/);
  assert.equal(seen.length, 1);
  assert.equal(header(seen[0]!.init, "Authorization"), `Bearer ${access}`);
});

test("an expired Grok CLI login asks for Grok's next run instead of refreshing it", async () => {
  const { seen, fetchImpl } = recorder(() => assert.fail("no request with an expired login"));
  const opts: QuotaDiscoveryOptions = {
    env: {},
    homedir: HOME,
    readAuth: () => ({}),
    fetchImpl,
    readFile: files({
      [join(HOME, ".grok/auth.json")]: { "https://auth.x.ai::client": { key: jwt({ exp: inHours(-2) }), oidc_issuer: "https://auth.x.ai" } },
    }),
  };
  await assert.rejects(byId(discoverQuotaProviders(opts), "xai").fetch(signal()), /renews on Grok's next run/);
  assert.equal(seen.length, 0);
});

test("a refused OpenCode xAI login falls through to the Grok CLI login", async () => {
  const grokAccess = jwt({ exp: inHours(5), sub: "grok" });
  const openCodeAccess = jwt({ exp: inHours(5), sub: "opencode" });
  const { seen, fetchImpl } = recorder((_url, init) => header(init, "Authorization") === `Bearer ${openCodeAccess}`
    ? new Response(null, { status: 401 })
    : new Response(new Uint8Array([0, 0, 0, 0, 0]), { status: 200, headers: { "grpc-status": "0" } }));
  const opts: QuotaDiscoveryOptions = {
    env: {},
    homedir: HOME,
    readAuth: () => ({ xai: { type: "oauth", access: openCodeAccess, expires: Date.now() + 3_600_000 } }),
    fetchImpl,
    readFile: files({
      [join(HOME, ".grok/auth.json")]: { "https://auth.x.ai::client": { key: grokAccess, oidc_issuer: "https://auth.x.ai" } },
    }),
  };
  await assert.rejects(byId(discoverQuotaProviders(opts), "xai").fetch(signal()), /no usable current-period usage/);
  assert.deepEqual(seen.map((call) => header(call.init, "Authorization")), [`Bearer ${openCodeAccess}`, `Bearer ${grokAccess}`]);
});

const DAY = 86_400_000;
const weekEnding = (end: number) => ({ billingCycleStart: String(end - 7 * DAY), billingCycleEnd: String(end) });

test("Cursor's int64 epochs give a window its reset and period; a plan merged into Grok reads as Grok's week", async () => {
  const end = Date.now() + 2 * DAY;
  const { fetchImpl } = recorder((url) => {
    if (url.endsWith("/GetCurrentPeriodUsage")) return json({ ...weekEnding(end), planUsage: { autoPercentUsed: 12, totalPercentUsed: 30 } });
    if (url.endsWith("/GetPlanInfo")) {
      return json({
        planInfo: { planName: "Free", billingCycleEnd: String(end + 20 * DAY), includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY", includedUsageResetsAt: String(end) },
        isMerged: true,
      });
    }
    return json({});
  });
  const opts: QuotaDiscoveryOptions = {
    env: {},
    homedir: HOME,
    readAuth: () => ({}),
    fetchImpl,
    readFile: files({ [join(HOME, ".config/cursor/auth.json")]: { accessToken: jwt({ exp: inHours(24) }) } }),
  };
  const snapshot = await byId(discoverQuotaProviders(opts), "cursor").fetch(signal());
  assert.equal(snapshot.accountLabel, "Grok Free");
  const window = (id: string) => snapshot.windows.find((entry) => entry.id === id);
  assert.deepEqual(
    { label: window("billing_cycle")?.label, used: window("billing_cycle")?.used, resetsAt: window("billing_cycle")?.resetsAt, periodMs: window("billing_cycle")?.periodMs },
    { label: "7d", used: 30, resetsAt: end, periodMs: 7 * DAY },
  );
  assert.deepEqual([window("auto")?.used, window("auto")?.resetsAt], [12, end]);
});

test("a unified Grok build's login reads its plan on Cursor's backend before an old xAI login", async () => {
  const unified = jwt({ exp: inHours(5), sub: "unified" });
  const end = Date.now() + 3 * DAY;
  const { seen, fetchImpl } = recorder((url) => {
    if (url.endsWith("/GetCurrentPeriodUsage")) return json({ ...weekEnding(end), planUsage: { totalPercentUsed: 42 } });
    if (url.endsWith("/GetPlanInfo")) return json({ planInfo: { planName: "SuperGrok", includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY" }, isMerged: true });
    return json({});
  });
  const opts: QuotaDiscoveryOptions = {
    env: {},
    homedir: HOME,
    readAuth: () => ({}),
    fetchImpl,
    readFile: files({
      [join(HOME, ".grok/auth.json")]: {
        "https://auth.x.ai::client": { key: jwt({ exp: inHours(-300) }), oidc_issuer: "https://auth.x.ai" },
        "cursor::session": { key: unified, refresh_token: "kept-by-the-cli" },
      },
    }),
  };
  assert.ok(listConfiguredQuotaProviders(opts).includes("xai"));
  const snapshot = await byId(discoverQuotaProviders(opts), "xai").fetch(signal());
  assert.equal(snapshot.accountLabel, "SuperGrok");
  const cycle = snapshot.windows.find((window) => window.id === "billing_cycle");
  assert.deepEqual([cycle?.label, cycle?.used, cycle?.resetsAt], ["7d", 42, end]);
  assert.ok(seen.length > 0);
  assert.ok(seen.every((call) => call.url.startsWith("https://api2.cursor.sh/aiserver.v1.DashboardService/")
    && header(call.init, "Authorization") === `Bearer ${unified}`));
});

test("a unified build left signed out asks for `grok login`, not for a renewal that never comes", async () => {
  const { seen, fetchImpl } = recorder(() => assert.fail("no request with an expired login"));
  const opts: QuotaDiscoveryOptions = {
    env: {},
    homedir: HOME,
    readAuth: () => ({}),
    fetchImpl,
    readFile: files({
      [join(HOME, ".grok/auth.json")]: { "https://auth.x.ai::client": { key: jwt({ exp: inHours(-300) }), oidc_issuer: "https://auth.x.ai" } },
      [join(HOME, ".grok/channel-switch.json")]: { channel: "unified", binary: "agent-host" },
    }),
  };
  await assert.rejects(byId(discoverQuotaProviders(opts), "xai").fetch(signal()), /Not signed in to Grok — run `grok login`/);
  assert.equal(seen.length, 0);
});

test("a refused unified login falls through to the xAI login, and a new sign-in changes the fingerprint", async () => {
  const unified = jwt({ exp: inHours(5), sub: "unified" });
  const xai = jwt({ exp: inHours(5), sub: "xai" });
  const { seen, fetchImpl } = recorder((url) => url.startsWith("https://api2.cursor.sh/")
    ? json({ code: "unauthenticated" }, 401)
    : new Response(new Uint8Array([0, 0, 0, 0, 0]), { status: 200, headers: { "grpc-status": "0" } }));
  const stored: Record<string, unknown> = {
    [join(HOME, ".grok/auth.json")]: {
      "cursor::session": { key: unified },
      "https://auth.x.ai::client": { key: xai, oidc_issuer: "https://auth.x.ai" },
    },
  };
  const opts: QuotaDiscoveryOptions = { env: {}, homedir: HOME, readAuth: () => ({}), fetchImpl, readFile: files(stored) };
  const provider = byId(discoverQuotaProviders(opts), "xai");
  await assert.rejects(provider.fetch(signal()), /no usable current-period usage/);
  assert.deepEqual(seen.map((call) => header(call.init, "Authorization")), [`Bearer ${unified}`, `Bearer ${xai}`]);

  const before = provider.credentialFingerprint?.();
  assert.match(before ?? "", /^[0-9a-f]{64}$/);
  stored[join(HOME, ".grok/auth.json")] = { "cursor::session": { key: jwt({ exp: inHours(9), sub: "signed-in-again" }) } };
  assert.notEqual(provider.credentialFingerprint?.(), before);
});

test("a unified login without a plan falls through to an xAI login that has one", async () => {
  const unified = jwt({ exp: inHours(5), sub: "unified" });
  const xai = jwt({ exp: inHours(5), sub: "xai" });
  const { seen, fetchImpl } = recorder((url) => url.startsWith("https://api2.cursor.sh/")
    ? json(url.endsWith("/GetCurrentPeriodUsage") ? { enabled: false } : {})
    // gRPC-web frame: field 1 (fixed32) = 25 % used.
    : new Response(new Uint8Array([0, 0, 0, 0, 5, 0x0d, 0, 0, 0xc8, 0x41]), { status: 200, headers: { "grpc-status": "0" } }));
  const opts: QuotaDiscoveryOptions = {
    env: {},
    homedir: HOME,
    readAuth: () => ({}),
    fetchImpl,
    readFile: files({
      [join(HOME, ".grok/auth.json")]: {
        "cursor::session": { key: unified },
        "https://auth.x.ai::client": { key: xai, oidc_issuer: "https://auth.x.ai" },
      },
    }),
  };
  const snapshot = await byId(discoverQuotaProviders(opts), "xai").fetch(signal());
  assert.equal(snapshot.windows.find((window) => window.id === "billing_cycle")?.used, 25);
  assert.equal(header(seen.at(-1)!.init, "Authorization"), `Bearer ${xai}`);
});

test("with no login holding a plan, Grok reports the missing plan rather than a refused login", async () => {
  const { fetchImpl } = recorder((url) => url.startsWith("https://api2.cursor.sh/")
    ? json(url.endsWith("/GetCurrentPeriodUsage") ? { enabled: false } : {})
    : new Response("", { status: 401 }));
  const opts: QuotaDiscoveryOptions = {
    env: {},
    homedir: HOME,
    readAuth: () => ({}),
    fetchImpl,
    readFile: files({
      [join(HOME, ".grok/auth.json")]: {
        "https://auth.x.ai::client": { key: jwt({ exp: inHours(5) }), oidc_issuer: "https://auth.x.ai" },
        "cursor::session": { key: jwt({ exp: inHours(5) }) },
      },
    }),
  };
  await assert.rejects(byId(discoverQuotaProviders(opts), "xai").fetch(signal()), /No active Grok subscription/);
});

test("Cursor and Grok accounts read only their own login", async () => {
  const registered = new Map<string, QuotaProvider>();
  const harness = (id: string, family: string, configDir: string): HarnessProvider => ({
    descriptor: { id, name: id, accountLabel: "Work" },
    limitsAccount: () => ({ family, configDir }),
  } as unknown as HarnessProvider);
  const accountToken = jwt({ exp: inHours(5) });
  const { seen, fetchImpl } = recorder((url) => url.includes("cursor") ? cursorAnswer(url)
    : new Response(new Uint8Array([0, 0, 0, 0, 0]), { status: 200, headers: { "grpc-status": "0" } }));
  const accounts = createHarnessAccountLimits({
    limits: { register: (provider) => registered.set(provider.id, provider), unregister: (id) => registered.delete(id) },
    harnesses: () => [harness("cursor-work", "cursor", "/acct/cursor/config"), harness("grok-work", "xai", "/acct/grok")],
    reserved: new Set(),
    discovery: {
      env: { CURSOR_TOKEN: "server-wide", GROK_HOME: "/default-grok" },
      homedir: HOME,
      readAuth: () => ({ xai: { type: "oauth", access: "opencode-login" } }),
      fetchImpl,
      readFile: files({
        "/acct/cursor/config/cursor/auth.json": { accessToken: accountToken },
        "/acct/grok/auth.json": { "https://auth.x.ai::client": { key: accountToken, oidc_issuer: "https://auth.x.ai" } },
        "/default-grok/auth.json": { "https://auth.x.ai::client": { key: "default-login", oidc_issuer: "https://auth.x.ai" } },
      }),
    },
  });
  accounts.reconcile();
  assert.deepEqual([...registered.keys()].sort(), ["cursor-work", "grok-work"]);
  assert.equal(registered.get("grok-work")!.account?.().family, "xai");
  const cursor = await registered.get("cursor-work")!.fetch(signal());
  assert.equal(cursor.providerId, "cursor-work");
  await assert.rejects(registered.get("grok-work")!.fetch(signal()), /no usable current-period usage/);
  assert.ok(seen.every((call) => header(call.init, "Authorization") === `Bearer ${accountToken}`));
});

test("recipes are validated where they are declared", () => {
  const base = { id: "acme", url: "https://api.acme.test/usage", windows: [{ id: "monthly", usedPercent: "pct" }] };
  assert.equal(parseQuotaProviderSpec(base).id, "acme");
  assert.throws(() => parseQuotaProviderSpec({ ...base, url: "http://api.acme.test/usage", credential: { login: ["acme"] } }), /only sent over https/);
  assert.doesNotThrow(() => parseQuotaProviderSpec({ ...base, url: "http://127.0.0.1:9/usage", credential: { login: ["acme"] } }));
  assert.throws(() => parseQuotaProviderSpec({ ...base, url: "https://user:pw@api.acme.test/" }), /must not carry credentials/);
  assert.throws(() => parseQuotaProviderSpec({ ...base, windowsPath: "data" }), /exclude each other/);
  assert.throws(() => parseQuotaProviderSpec({ ...base, windows: [{ id: "w", used: "a" }] }), /needs usedPercent/);
  assert.throws(() => parseQuotaProviderSpec({ ...base, credential: { login: ["../etc"] } }), /login keys/);
  assert.throws(() => parseQuotaProviderSpec({ ...base, credential: { env: "x; rm" } }), /environment variable/);
  assert.throws(() => parseQuotaProviderSpec({ ...base, credential: { env: "KEY", header: "x-key\r\nevil" } }), /header name/);
  assert.throws(() => parseQuotaProviderSpecs([base, base]), /duplicate id/);
  // The first version's shape keeps working.
  assert.deepEqual(parseQuotaProviderSpecs({ providers: [{ id: "old", url: "https://x.test", bearerEnv: "TOKEN", windowsPath: "data.windows" }] })[0],
    { id: "old", url: "https://x.test", bearerEnv: "TOKEN", windowsPath: "data.windows" });
});

test("a recipe maps percent, amount, per-item and balance fields like a built-in", async () => {
  const { seen, fetchImpl } = recorder(() => json({
    plan: { name: "Team" },
    usage: { pct: 42, spentCents: 1250, capCents: 5000, reset: "2026-12-01T00:00:00Z" },
    limits: [{ kind: "5h", left: 30, total: 100 }, { kind: "Weekly", left: 900, total: 1000 }],
    wallet: { credits: 1234.5 },
  }));
  const provider = createHttpQuotaProvider(parseQuotaProviderSpec({
    id: "acme",
    name: "Acme AI",
    url: "https://api.acme.test/usage",
    credential: { env: "ACME_KEY", header: "x-api-key" },
    accountLabelPath: "plan.name",
    windows: [
      { id: "plan", label: "Plan", usedPercent: "usage.pct", resetAt: "usage.reset", windowSeconds: 2_592_000 },
      { id: "spend", label: "Spend", used: "usage.spentCents", limit: "usage.capCents", unit: "currency", scale: 0.01 },
      { id: "quota", each: "limits", idPath: "kind", labelPath: "kind", remaining: "left", limit: "total", unit: "requests" },
    ],
    balances: [{ id: "credits", label: "Credits", amount: "wallet.credits", currency: "usd" }],
  }), { fetchImpl, env: { ACME_KEY: "k-1" } });
  assert.equal(provider.name, "Acme AI");
  const snapshot = await provider.fetch(signal());
  assert.equal(header(seen[0]!.init, "x-api-key"), "k-1");
  assert.equal(seen[0]!.init.redirect, "error");
  assert.equal(snapshot.accountLabel, "Team");
  const byWindow = Object.fromEntries(snapshot.windows.map((window) => [window.id, window]));
  assert.deepEqual(
    { used: byWindow.plan!.used, limit: byWindow.plan!.limit, unit: byWindow.plan!.unit, resetsAt: byWindow.plan!.resetsAt, periodMs: byWindow.plan!.periodMs },
    { used: 42, limit: 100, unit: "percent", resetsAt: Date.parse("2026-12-01T00:00:00Z"), periodMs: 2_592_000_000 },
  );
  assert.deepEqual([byWindow.spend!.used, byWindow.spend!.limit, byWindow.spend!.unit], [12.5, 50, "currency"]);
  assert.deepEqual([byWindow["quota-5h"]!.used, byWindow["quota-5h"]!.limit, byWindow["quota-5h"]!.label], [70, 100, "5h"]);
  assert.deepEqual([byWindow["quota-weekly"]!.used, byWindow["quota-weekly"]!.limit], [100, 1000]);
  assert.equal(byWindow.credits!.limit, 1234.5);
  assert.match(byWindow.credits!.label, /^Credits · 1234\.50 USD$/);
});

test("a recipe tries each harness login and reports a refused key", async () => {
  const authFile = "/oc/auth.json";
  const piFile = "/pi/auth.json";
  const discovery: QuotaDiscoveryOptions = {
    homedir: HOME,
    paths: { authFile, authFiles: [authFile, piFile] },
    readFile: files({ [authFile]: { acme: { type: "api", key: "stale" } }, [piFile]: { acme: { type: "api", key: "fresh" } } }),
  };
  const spec = parseQuotaProviderSpec({
    id: "acme",
    url: "https://api.acme.test/usage",
    credential: { login: ["acme"] },
    windows: [{ id: "month", usedPercent: "pct" }],
  });
  const ok = recorder((_url, init) => header(init, "authorization") === "Bearer fresh" ? json({ pct: 10 }) : new Response(null, { status: 401 }));
  const snapshot = await createHttpQuotaProvider(spec, { fetchImpl: ok.fetchImpl, env: {}, discovery }).fetch(signal());
  assert.equal(snapshot.windows[0]!.used, 10);
  assert.deepEqual(ok.seen.map((call) => header(call.init, "authorization")), ["Bearer stale", "Bearer fresh"]);

  const refused = recorder(() => new Response(null, { status: 403 }));
  await assert.rejects(createHttpQuotaProvider(spec, { fetchImpl: refused.fetchImpl, env: {}, discovery }).fetch(signal()), /acme key rejected/);

  const nobody = recorder(() => assert.fail("no request without a login"));
  await assert.rejects(
    createHttpQuotaProvider(spec, { fetchImpl: nobody.fetchImpl, env: {}, discovery: { ...discovery, readFile: files({}) } }).fetch(signal()),
    /not signed in on this host/,
  );
});

test("an answer without the declared fields is an error, never an empty card", async () => {
  const { fetchImpl } = recorder(() => json({ unrelated: true }));
  const provider = createHttpQuotaProvider(parseQuotaProviderSpec({
    id: "acme", url: "https://api.acme.test/usage", windows: [{ id: "month", usedPercent: "pct" }],
  }), { fetchImpl, env: {} });
  await assert.rejects(provider.fetch(signal()), /without the declared usage fields/);
});

test("package sources take a free id, carry their name, and leave on removal", async () => {
  const limits = createUsageLimitService({ pollMs: 3_600_000 });
  limits.register({ id: "taken", fetch: async () => ({ providerId: "taken", windows: [], fetchedAt: 0, stale: false }) });
  const registry = createLimitSourceRegistry({ limits, reserved: () => new Set(["cursor"]) });
  const { fetchImpl } = recorder(() => json({ pct: 25 }));
  const recipe = { id: "acme", name: "Acme AI", url: "https://api.acme.test/usage", windows: [{ id: "month", usedPercent: "pct" }] };
  assert.throws(() => registry.declare("acme-usage", { ...recipe, id: "cursor" }), /taken/);
  assert.throws(() => registry.declare("acme-usage", { ...recipe, id: "taken" }), /taken/);
  assert.throws(() => registry.declare("acme-usage", { ...recipe, url: "ftp://x" }), (error: Error & { code?: string }) => error.code === "invalid-input");
  const remove = createLimitSourceRegistry({ limits, reserved: () => new Set(), http: { fetchImpl, env: {} } }).declare("acme-usage", recipe);
  await limits.refresh("acme");
  const snapshot = limits.snapshots().find((entry) => entry.providerId === "acme");
  assert.equal(snapshot?.name, "Acme AI");
  assert.equal(snapshot?.windows[0]?.used, 25);
  remove();
  assert.ok(!limits.providerIds().includes("acme"));
  limits.stop();
});
