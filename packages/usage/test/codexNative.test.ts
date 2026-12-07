import assert from "node:assert/strict";
import test from "node:test";
import type { QuotaDiscoveryOptions } from "../src/opencodeAuth.ts";
import {
  loadCodexCredential,
  jwtAccountId,
  jwtExpiresAt,
  CODEX_TOKEN_URL,
  CODEX_CLIENT_ID,
  codexAccountLabel,
  createCodexProvider,
} from "../src/providers/codex.ts";
import { resolveQuotaRuntime } from "../src/opencodeAuth.ts";
import { discoverQuotaProviders } from "../src/providers/index.ts";

const createJwt = (payload: Record<string, unknown>): string => {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature`;
};

test("jwtAccountId extracts accountId from OpenAI custom claims or root", () => {
  const tokenWithCustom = createJwt({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-custom-123" },
  });
  assert.equal(jwtAccountId(tokenWithCustom), "acct-custom-123");

  const tokenWithRoot = createJwt({
    chatgpt_account_id: "acct-root-456",
  });
  assert.equal(jwtAccountId(tokenWithRoot), "acct-root-456");

  assert.equal(jwtAccountId("not-a-jwt"), null);
});

test("jwtExpiresAt extracts expiration timestamp in milliseconds", () => {
  const token = createJwt({ exp: 1_800_000_000 });
  assert.equal(jwtExpiresAt(token), 1_800_000_000_000);
  assert.equal(jwtExpiresAt("not-a-jwt"), null);
});

test("loadCodexCredential discovers native ~/.codex/auth.json credentials", () => {
  const token = createJwt({
    exp: 2_000_000_000,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-native" },
  });
  const now = 1_800_000_000_000;
  const runtime = {
    home: "/home/user",
    now: () => now,
    env: {},
    readAuth: () => ({}),
    readFile: (path: string) => {
      if (path === "/home/user/.codex/auth.json") {
        return JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            access_token: token,
            refresh_token: "ref-native-123",
            account_id: "acct-native",
          },
        });
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
  } as any;

  const cred = loadCodexCredential(runtime);
  assert.ok(cred);
  assert.equal(cred.source, "native");
  assert.equal(cred.accessToken, token);
  assert.equal(cred.refreshToken, "ref-native-123");
  assert.equal(cred.accountId, "acct-native");
  assert.equal(cred.expires, 2_000_000_000_000);
});

test("loadCodexCredential prefers valid native credentials over expired OpenCode credentials", () => {
  const now = 1_800_000_000_000;
  const freshNativeToken = createJwt({ exp: 1_900_000_000 });
  const runtime = {
    home: "/home/user",
    now: () => now,
    env: {},
    readAuth: () => ({
      openai: {
        access: "expired-opencode-access",
        refresh: "opencode-refresh",
        expires: now - 100_000, // expired!
        accountId: "acct-opencode",
      },
    }),
    readFile: (path: string) => {
      if (path === "/home/user/.codex/auth.json") {
        return JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            access_token: freshNativeToken,
            refresh_token: "native-refresh",
            account_id: "acct-native",
          },
        });
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
  } as any;

  const cred = loadCodexCredential(runtime);
  assert.ok(cred);
  assert.equal(cred.source, "native");
  assert.equal(cred.accessToken, freshNativeToken);
  assert.equal(cred.accountId, "acct-native");
});

test("Codex provider refreshes expired token before fetch using refresh_token", async () => {
  const now = 1_800_000_000_000;
  const refreshedToken = createJwt({
    exp: 1_900_000_000,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-refreshed" },
  });

  const calls: string[] = [];
  let authWrites = 0;

  const opts: QuotaDiscoveryOptions = {
    now: () => now,
    env: {},
    homedir: "/home/user",
    readAuth: () => ({
      openai: {
        access: "expired-access",
        refresh: "refresh-val-999",
        expires: now - 60_000, // expired
      },
    }),
    writeAuth: () => {
      authWrites++;
    },
    readFile: () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (url === CODEX_TOKEN_URL) {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.grant_type, "refresh_token");
        assert.equal(body.refresh_token, "refresh-val-999");
        assert.equal(body.client_id, CODEX_CLIENT_ID);
        return new Response(JSON.stringify({
          access_token: refreshedToken,
          refresh_token: "new-refresh-val",
          expires_in: 3600,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${refreshedToken}`);
        assert.equal(new Headers(init?.headers).get("chatgpt-account-id"), "acct-refreshed");
        return new Response(JSON.stringify({
          plan_type: "pro",
          rate_limit: {
            primary_window: { used_percent: 10, limit_window_seconds: 18_000, reset_at: 1_900_000_000 },
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch,
  };

  const providers = discoverQuotaProviders(opts);
  const codex = providers.find((p) => p.id === "codex");
  assert.ok(codex);

  const snapshot = await codex.fetch(new AbortController().signal);
  assert.equal(snapshot.providerId, "codex");
  assert.equal(snapshot.accountLabel, "Pro · personal · from OpenCode");
  assert.equal(calls.length, 2);
  assert.equal(calls[0], CODEX_TOKEN_URL);
  assert.equal(calls[1], "https://chatgpt.com/backend-api/wham/usage");
  assert.equal(authWrites, 1);
});

test("Codex provider retries on HTTP 401 after token refresh", async () => {
  const now = 1_800_000_000_000;
  const initialToken = "maybe-revoked-token";
  const refreshedToken = createJwt({ exp: 1_900_000_000 });

  let attempts = 0;
  const calls: string[] = [];

  const opts: QuotaDiscoveryOptions = {
    now: () => now,
    env: {},
    homedir: "/home/user",
    readAuth: () => ({
      openai: {
        access: initialToken,
        refresh: "refresh-val-123",
      },
    }),
    readFile: () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        attempts++;
        if (attempts === 1) {
          // First attempt fails with 401
          return new Response("", { status: 401 });
        }
        // Second attempt after refresh succeeds
        return new Response(JSON.stringify({
          plan_type: "team",
          rate_limit: {
            primary_window: { used_percent: 30, limit_window_seconds: 18_000, reset_at: 1_900_000_000 },
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === CODEX_TOKEN_URL) {
        return new Response(JSON.stringify({
          access_token: refreshedToken,
          expires_in: 3600,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch,
  };

  const providers = discoverQuotaProviders(opts);
  const codex = providers.find((p) => p.id === "codex");
  assert.ok(codex);

  const snapshot = await codex.fetch(new AbortController().signal);
  assert.equal(snapshot.accountLabel, "Business · from OpenCode");
  assert.equal(attempts, 2);
  assert.deepEqual(calls, [
    "https://chatgpt.com/backend-api/wham/usage",
    CODEX_TOKEN_URL,
    "https://chatgpt.com/backend-api/wham/usage",
  ]);
});

test("Codex 401 without refresh token produces descriptive error without claiming session expired", async () => {
  const opts: QuotaDiscoveryOptions = {
    readAuth: () => ({
      openai: {
        access: "revoked-token-without-refresh",
      },
    }),
    env: {},
    homedir: "/unused",
    readFile: () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    fetchImpl: (async () => new Response("", { status: 401 })) as typeof fetch,
  };

  const providers = discoverQuotaProviders(opts);
  const codex = providers.find((p) => p.id === "codex");
  assert.ok(codex);

  await assert.rejects(
    () => codex.fetch(new AbortController().signal),
    (error: Error) => {
      assert.match(error.message, /Codex quota feed authentication failed \(HTTP 401\)/);
      assert.match(error.message, /this does not indicate that the active Codex session expired/);
      assert.match(error.message, /Check the Usage credential/);
      assert.doesNotMatch(error.message, /revoked-token-without-refresh/);
      return true;
    },
  );
});

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const usageBody = (plan: string, used: number) => JSON.stringify({
  plan_type: plan,
  rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 18_000, reset_at: 1_900_000_000 } },
});
const missing = () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); };

test("an expired Codex login still answers for the Codex card; a fresh OpenCode login of another workspace never stands in", async () => {
  const now = 1_800_000_000_000;
  const expiredPersonal = createJwt({ exp: 1_700_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-personal-1a2b", chatgpt_plan_type: "plus" } });
  const freshBusiness = createJwt({ exp: 1_900_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-business-9z8y" } });
  const files = new Map<string, string>([["/home/user/.codex/auth.json", JSON.stringify({
    tokens: { access_token: expiredPersonal, refresh_token: "native-refresh", account_id: "acct-personal-1a2b" },
  })]]);
  const runtime = resolveQuotaRuntime({
    now: () => now,
    env: {},
    homedir: "/home/user",
    readAuth: () => ({ openai: { access: freshBusiness, refresh: "opencode-refresh", expires: now + 3_600_000 } }),
    readFile: (path) => files.get(path) ?? missing(),
  });
  const cred = loadCodexCredential(runtime);
  assert.equal(cred?.source, "native");
  assert.equal(cred?.accountId, "acct-personal-1a2b");
});

test("environment and OpenCode logins answer only when Codex has no login", () => {
  const cred = loadCodexCredential(resolveQuotaRuntime({
    env: {},
    homedir: "/home/user",
    readAuth: () => ({ openai: { access: "opencode-access" } }),
    readFile: missing,
  }));
  assert.equal(cred?.source, "opencode");
});

test("a renewed Codex account login is written back to its own auth.json, and its card names plan and workspace", async () => {
  const now = 1_800_000_000_000;
  const path = "/accounts/business/auth.json";
  const expired = createJwt({ exp: 1_700_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-business-9z8y" } });
  const renewed = createJwt({ exp: 1_900_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-business-9z8y" } });
  const files = new Map<string, string>([[path, JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: { id_token: "old-id", access_token: expired, refresh_token: "single-use", account_id: "acct-business-9z8y" },
    last_refresh: "2026-11-01T00:00:00.000Z",
  })]]);
  const writes: Array<{ path: string; value: Record<string, unknown> }> = [];
  const runtime = resolveQuotaRuntime({
    now: () => now,
    env: {},
    homedir: "/home/user",
    readAuth: () => ({}),
    readFile: (file) => files.get(file) ?? missing(),
    writeCodexAuth: (file, value) => { writes.push({ path: file, value }); files.set(file, JSON.stringify(value)); },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === CODEX_TOKEN_URL) {
        assert.equal(JSON.parse(String(init?.body)).refresh_token, "single-use");
        return new Response(JSON.stringify({ access_token: renewed, refresh_token: "next-single-use", id_token: "new-id", expires_in: 3600 }), { status: 200 });
      }
      if (url === USAGE_URL) {
        assert.equal(new Headers(init?.headers).get("chatgpt-account-id"), "acct-business-9z8y");
        return new Response(usageBody("team", 14), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch,
  });
  const codex = createCodexProvider(runtime, {
    configDir: "/accounts/business",
    account: () => ({ family: "codex", harnessId: "codex-business", label: "Business" }),
  });
  const snapshot = await codex.fetch(new AbortController().signal);
  assert.equal(snapshot.accountLabel, "Business · workspace …9z8y");
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.path, path);
  const tokens = writes[0]?.value.tokens as Record<string, unknown>;
  assert.equal(tokens.access_token, renewed);
  assert.equal(tokens.refresh_token, "next-single-use");
  assert.equal(tokens.id_token, "new-id");
  assert.equal(tokens.account_id, "acct-business-9z8y");
  assert.equal(writes[0]?.value.OPENAI_API_KEY, null);
  assert.equal(writes[0]?.value.last_refresh, new Date(now).toISOString());
});

test("a Codex login is never renewed where it cannot be written back, and never over a newer copy", async () => {
  const now = 1_800_000_000_000;
  const expired = createJwt({ exp: 1_700_000_000 });
  const tokenCalls: string[] = [];
  const base = resolveQuotaRuntime({
    now: () => now,
    env: {},
    homedir: "/home/user",
    readAuth: () => ({}),
    readFile: () => JSON.stringify({ tokens: { access_token: expired, refresh_token: "single-use" } }),
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === CODEX_TOKEN_URL) {
        tokenCalls.push(url);
        return new Response(JSON.stringify({ access_token: createJwt({ exp: 1_900_000_000 }), refresh_token: "next" }), { status: 200 });
      }
      return new Response(usageBody("plus", 5), { status: 200 });
    }) as typeof fetch,
  });
  const { writeCodexAuth: _omitted, ...withoutWriter } = base;
  await createCodexProvider(withoutWriter).fetch(new AbortController().signal);
  assert.equal(tokenCalls.length, 0);

  // Codex renewed the file itself between the read and the write: keep its copy.
  let reads = 0;
  const writes: unknown[] = [];
  const racing = {
    ...base,
    readFile: () => JSON.stringify({ tokens: { access_token: expired, refresh_token: reads++ === 0 ? "single-use" : "codex-renewed" } }),
    writeCodexAuth: (_path: string, value: Record<string, unknown>) => { writes.push(value); },
  };
  await createCodexProvider(racing).fetch(new AbortController().signal);
  assert.equal(tokenCalls.length, 1);
  assert.equal(writes.length, 0);
});

test("Codex card labels tell personal accounts and workspaces of one email apart", () => {
  assert.equal(codexAccountLabel("plus", "user-abcd1234", "native"), "Plus · personal");
  assert.equal(codexAccountLabel("team", "ws-00ff-9z8y", "native"), "Business · workspace …9z8y");
  assert.equal(codexAccountLabel("enterprise", null, "env"), "Enterprise · from environment");
  assert.equal(codexAccountLabel(null, null, "native"), "Codex");
});
