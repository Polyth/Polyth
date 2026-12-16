import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import type { QuotaProvider } from "../index.ts";
import type { UsageLimitAccount } from "../limits.ts";
import {
  numberValue,
  objectValue,
  stringValue,
  timestampValue,
  type OpenCodeAuth,
  type QuotaRuntime,
} from "../opencodeAuth.ts";
import { mapProviderUsage, usageWindow } from "../ocWindows.ts";
import {
  CursorDashboardRejected,
  CursorNoSubscription,
  grokPlanLabel,
  readCursorDashboard,
  type DiscoverableProvider,
} from "./adapters.ts";

const USAGE_URL = "https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig";
const TOKEN_URL = "https://auth.x.ai/oauth2/token";
const EMPTY_GRPC_BODY = new Uint8Array([0, 0, 0, 0, 0]);

interface XaiEntry extends Record<string, unknown> {
  type: "oauth";
  access?: string;
  refresh?: string;
  expires?: number;
}

const xaiEntry = (runtime: QuotaRuntime): XaiEntry | null => {
  const entry = objectValue(runtime.readAuth().xai);
  if (entry?.type !== "oauth") return null;
  if (!stringValue(entry.access) && !stringValue(entry.refresh)) return null;
  return entry as XaiEntry;
};

const jwtExpiry = (token: string): number | null => {
  try {
    const payload = token.split(".")[1];
    return payload
      ? numberValue(objectValue(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")))?.exp)
      : null;
  } catch {
    return null;
  }
};

const readVarint = (bytes: Uint8Array, state: { index: number }): bigint | null => {
  let value = 0n;
  for (let shift = 0n; state.index < bytes.length && shift < 64n; shift += 7n) {
    const byte = bytes[state.index++]!;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return value;
  }
  return null;
};

interface FixedField { path: number[]; value: number; order: number }
interface VarintField { path: number[]; value: bigint }
interface Scan { fixed: FixedField[]; varints: VarintField[] }

const scanMessage = (
  bytes: Uint8Array,
  path: number[] = [],
  depth = 0,
  order = { value: 0 },
): Scan | null => {
  const state = { index: 0 };
  const result: Scan = { fixed: [], varints: [] };
  while (state.index < bytes.length) {
    const key = readVarint(bytes, state);
    if (key === null || key === 0n) return null;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    const fieldPath = [...path, field];
    if (wire === 0) {
      const value = readVarint(bytes, state);
      if (value === null) return null;
      result.varints.push({ path: fieldPath, value });
    } else if (wire === 1) {
      if (state.index + 8 > bytes.length) return null;
      state.index += 8;
    } else if (wire === 2) {
      const length = readVarint(bytes, state);
      if (length === null || length > BigInt(bytes.length - state.index)) return null;
      const end = state.index + Number(length);
      if (depth < 4 && length > 0n) {
        const nested = scanMessage(bytes.slice(state.index, end), fieldPath, depth + 1, order);
        if (nested) {
          result.fixed.push(...nested.fixed);
          result.varints.push(...nested.varints);
        }
      }
      state.index = end;
    } else if (wire === 5) {
      if (state.index + 4 > bytes.length) return null;
      const view = new DataView(bytes.buffer, bytes.byteOffset + state.index, 4);
      result.fixed.push({ path: fieldPath, value: view.getFloat32(0, true), order: order.value++ });
      state.index += 4;
    } else {
      return null;
    }
  }
  return result;
};

const framedMessages = (bytes: Uint8Array): Uint8Array[] => {
  if (bytes.length < 5 || (bytes[0]! & 0x7f) !== 0) return [bytes];
  const messages: Uint8Array[] = [];
  let index = 0;
  while (index < bytes.length) {
    if (index + 5 > bytes.length) throw new Error("xAI billing returned malformed gRPC-web framing");
    const flags = bytes[index++]!;
    const length = bytes[index]! * 0x1000000
      + (bytes[index + 1]! << 16)
      + (bytes[index + 2]! << 8)
      + bytes[index + 3]!;
    index += 4;
    const end = index + length;
    if (end > bytes.length) throw new Error("xAI billing returned malformed gRPC-web framing");
    if ((flags & 0x80) === 0) {
      messages.push(bytes.slice(index, end));
    } else {
      const trailer = new TextDecoder().decode(bytes.slice(index, end));
      const status = trailer.match(/(?:^|\r?\n)grpc-status:\s*(\d+)/i)?.[1];
      if (status && status !== "0") throw new Error(`xAI billing RPC failed with status ${status}`);
    }
    index = end;
  }
  return messages;
};

const samePath = (left: number[], right: number[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

const parseUsage = (bytes: Uint8Array, now: number): { usedPercent: number; resetAt: number | null } => {
  const scan: Scan = { fixed: [], varints: [] };
  for (const message of framedMessages(bytes)) {
    const result = scanMessage(message);
    if (!result) throw new Error("xAI billing returned malformed protobuf");
    scan.fixed.push(...result.fixed);
    scan.varints.push(...result.varints);
  }
  const percent = scan.fixed
    .filter((field) =>
      (samePath(field.path, [1]) || samePath(field.path, [1, 1]))
      && Number.isFinite(field.value)
      && field.value >= 0
      && field.value <= 100)
    .sort((left, right) => left.path.length - right.path.length || left.order - right.order)[0]?.value;
  const resetCandidates = scan.varints
    .filter((field) => field.value >= 1_700_000_000n && field.value <= 2_100_000_000n)
    .map((field) => ({ ...field, resetAt: Number(field.value) * 1000 }))
    .filter((field) => field.resetAt > now);
  const preferred = resetCandidates.filter((field) => samePath(field.path, [1, 5, 1]));
  const resetAt = (preferred.length > 0 ? preferred : resetCandidates)
    .sort((left, right) => left.resetAt - right.resetAt)[0]?.resetAt ?? null;
  const hasPeriod = scan.varints.some((field) =>
    (field.path.length >= 2 && field.path[0] === 1 && field.path[1] === 6)
    || (samePath(field.path, [1, 8, 1]) && (field.value === 1n || field.value === 2n)));
  if (percent === undefined && resetAt !== null && hasPeriod) return { usedPercent: 0, resetAt };
  if (percent === undefined) throw new Error("xAI billing response had no usable current-period usage");
  return { usedPercent: percent, resetAt };
};

const freshAccess = async (
  runtime: QuotaRuntime,
  entry: XaiEntry,
  signal: AbortSignal,
): Promise<string> => {
  const access = stringValue(entry.access);
  const storedExpiry = numberValue(entry.expires);
  const jwt = access ? jwtExpiry(access) : null;
  const deadline = runtime.now() + 120_000;
  const needsRefresh = !access
    || (storedExpiry !== null && storedExpiry <= deadline)
    || (jwt !== null && jwt * 1000 <= deadline);
  if (!needsRefresh) return access;
  const refresh = stringValue(entry.refresh);
  if (!refresh) throw new Error("xAI OAuth access token is expired and has no usable refresh token");
  let response: Response;
  try {
    response = await runtime.fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: "b1a00492-073a-47ea-816f-4c329264a828",
        refresh_token: refresh,
        grant_type: "refresh_token",
      }),
      signal,
    });
  } catch {
    throw new Error("xAI OAuth refresh failed");
  }
  if (!response.ok) throw new Error(`xAI OAuth refresh failed with HTTP ${response.status}`);
  const payload = objectValue(await response.json().catch(() => null));
  const nextAccess = stringValue(payload?.access_token);
  if (!nextAccess) throw new Error("xAI OAuth refresh returned no access token");
  const next: XaiEntry = {
    ...entry,
    type: "oauth",
    access: nextAccess,
    refresh: stringValue(payload?.refresh_token) ?? refresh,
    expires: runtime.now() + (numberValue(payload?.expires_in) ?? 3600) * 1000,
  };
  const auth: OpenCodeAuth = runtime.readAuth();
  auth.xai = next;
  runtime.writeAuth(auth);
  return nextAccess;
};

const XAI_ISSUER = "https://auth.x.ai";
/** The login of a Grok Build 2.x ("unified") build, on Cursor's backend. */
const UNIFIED_LOGIN = "cursor::session";

/** A Grok Build sign-in. Grok keeps its logins per `GROK_HOME` (`~/.grok` by
 *  default) in `auth.json`: an xAI login keyed `<issuer>::<client id>` (1.x
 *  builds) or the unified builds' `cursor::session`. Either way the access
 *  token is the entry's `key`. */
interface GrokCliLogin {
  backend: "xai" | "cursor";
  access: string;
  expiresAt: number | null;
}

export const grokHome = (runtime: QuotaRuntime): string => {
  const configured = runtime.env.GROK_HOME?.trim();
  return configured ? resolve(configured.replace(/^~(?=\/|$)/, runtime.home)) : join(runtime.home, ".grok");
};

/** The Grok CLI's own sign-ins under `home`, the unified login first: a
 *  unified build runs on it. The file belongs to the CLI, which rotates its
 *  tokens under its own locks, so it is only ever read: an expired token waits
 *  for Grok's next run to renew it. An API-key entry is not a billing
 *  credential and is skipped. */
const readGrokCliLogins = (runtime: QuotaRuntime, home: string): GrokCliLogin[] => {
  let store: Record<string, unknown> | null;
  try {
    store = objectValue(JSON.parse(runtime.readFile(join(home, "auth.json"))));
  } catch {
    return [];
  }
  const logins = Object.entries(store ?? {}).flatMap(([key, value]): GrokCliLogin[] => {
    const entry = objectValue(value);
    const access = stringValue(entry?.key);
    if (!access) return [];
    const expiry = jwtExpiry(access);
    const expiresAt = expiry !== null ? expiry * 1000 : timestampValue(entry?.expires_at);
    if (key === UNIFIED_LOGIN) return [{ backend: "cursor", access, expiresAt }];
    const issuer = stringValue(entry?.oidc_issuer) ?? key.split("::")[0];
    if (issuer !== XAI_ISSUER || access.split(".").length !== 3) return [];
    return [{ backend: "xai", access, expiresAt }];
  });
  return [...logins.filter((login) => login.backend === "cursor"), ...logins.filter((login) => login.backend === "xai")];
};

/** Whether `home` runs a unified build. Such a build signs in on Cursor's
 *  backend and never renews an xAI login left from a 1.x build; the CLI
 *  records its release channel in `channel-switch.json`. */
const runsUnifiedBuild = (runtime: QuotaRuntime, home: string): boolean => {
  try {
    const record = objectValue(JSON.parse(runtime.readFile(join(home, "channel-switch.json"))));
    return stringValue(record?.channel)?.toLowerCase().startsWith("unified") ?? false;
  } catch {
    return false;
  }
};

type XaiLogin = { kind: "opencode"; entry: XaiEntry } | { kind: "grok"; login: GrokCliLogin };

const loginSecret = (login: XaiLogin): string => login.kind === "opencode"
  ? `${stringValue(login.entry.access) ?? ""}\0${stringValue(login.entry.refresh) ?? ""}`
  : login.login.access;

class XaiAuthRejected extends Error {}
/** This login reads, but its account has no plan; another login may have one. */
class XaiNoPlan extends Error {}

const fetchBilling = async (runtime: QuotaRuntime, access: string, signal: AbortSignal) => {
  let response: Response;
  try {
    response = await runtime.fetchImpl(USAGE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access}`,
        Origin: "https://grok.com",
        Referer: "https://grok.com/?_s=usage",
        Accept: "*/*",
        "Content-Type": "application/grpc-web+proto",
        "x-grpc-web": "1",
        "x-user-agent": "connect-es/2.1.1",
        "User-Agent": "Polyth",
      },
      body: EMPTY_GRPC_BODY,
      signal,
    });
  } catch {
    throw new Error("xAI billing request failed");
  }
  const grpcStatus = response.headers.get("grpc-status");
  // 16 UNAUTHENTICATED, 7 PERMISSION_DENIED: this login is refused, another may not be.
  if (response.status === 401 || response.status === 403 || grpcStatus === "16" || grpcStatus === "7") {
    throw new XaiAuthRejected("xAI sign-in rejected — sign in to Grok again");
  }
  if (grpcStatus && grpcStatus !== "0") throw new Error(`xAI billing RPC failed with status ${grpcStatus}`);
  if (!response.ok) throw new Error(`xAI billing request failed with HTTP ${response.status}`);
  return parseUsage(new Uint8Array(await response.arrayBuffer()), runtime.now());
};

/**
 * The Grok Build / SuperGrok usage. Without `source` it is the default `xai`
 * source: OpenCode's `xai` sign-in (refreshed in OpenCode's store as before),
 * then the Grok CLI's own logins, trying the next one when a login is refused.
 * With `source` it is one extra Grok account and reads only that account's
 * `<configDir>/auth.json` (its `GROK_HOME`). An xAI login reads xAI's credit
 * window; a unified build's login reads its plan on Cursor's backend, the
 * backend that build runs on.
 */
export const createXaiProvider = (
  runtime: QuotaRuntime,
  source?: { configDir: string; account(): UsageLimitAccount },
): DiscoverableProvider => {
  const home = () => source ? source.configDir : grokHome(runtime);
  const logins = (): XaiLogin[] => {
    const grok = readGrokCliLogins(runtime, home())
      .map((login): XaiLogin => ({ kind: "grok", login }));
    if (source) return grok;
    const entry = xaiEntry(runtime);
    return [...(entry ? [{ kind: "opencode", entry } as const] : []), ...grok];
  };
  const id = source?.account().harnessId ?? "xai";
  const provider: QuotaProvider = {
    id,
    async fetch(signal) {
      const available = logins();
      if (available.length === 0) throw new Error(source ? "Not signed in to Grok" : "xAI is not configured");
      let firstError: Error | null = null;
      for (const candidate of available) {
        try {
          let access: string;
          if (candidate.kind === "opencode") {
            // A refresh that fails leaves this login unusable, not the account.
            access = await freshAccess(runtime, candidate.entry, signal).catch((error: unknown) => {
              if (signal.aborted) throw error;
              throw new XaiAuthRejected(error instanceof Error ? error.message : String(error));
            });
          } else {
            const { backend, expiresAt } = candidate.login;
            if (expiresAt !== null && expiresAt <= runtime.now() + 60_000) {
              // A unified build left signed out never renews its old xAI login.
              throw new XaiAuthRejected(backend === "xai" && runsUnifiedBuild(runtime, home())
                ? "Not signed in to Grok — run `grok login`"
                : "Grok sign-in expired — it renews on Grok's next run");
            }
            access = candidate.login.access;
            if (backend === "cursor") {
              const plan = await readCursorDashboard(runtime, access, signal, {
                name: "Grok",
                rejected: "Grok sign-in rejected — sign in to Grok again",
              }).catch((error: unknown) => {
                if (error instanceof CursorDashboardRejected) throw new XaiAuthRejected(error.message);
                if (error instanceof CursorNoSubscription) throw new XaiNoPlan(error.message);
                throw error;
              });
              const windows = mapProviderUsage(plan.usage);
              if (windows.length === 0) throw new Error("Grok usage data could not be parsed");
              return {
                providerId: id,
                accountLabel: plan.planName ? grokPlanLabel(plan.planName) : "Grok",
                windows,
                fetchedAt: runtime.now(),
                stale: false,
              };
            }
          }
          const usage = await fetchBilling(runtime, access, signal);
          return {
            providerId: id,
            accountLabel: "xAI",
            windows: mapProviderUsage({
              windows: {
                billing_cycle: usageWindow({ usedPercent: usage.usedPercent, resetAt: usage.resetAt }),
              },
            }),
            fetchedAt: runtime.now(),
            stale: false,
          };
        } catch (error) {
          // Only a refused login, or one whose account has no plan, says
          // another login may still work.
          if (signal.aborted || !(error instanceof XaiAuthRejected || error instanceof XaiNoPlan)) throw error;
          // "No plan" is the more useful answer than a stale login's refusal.
          if (!firstError || (error instanceof XaiNoPlan && !(firstError instanceof XaiNoPlan))) firstError = error;
        }
      }
      throw firstError ?? new Error("xAI is not configured");
    },
    ...(source ? { account: source.account } : {}),
    // A `grok login` after a failed fetch is read at once, not after the backoff.
    credentialFingerprint() {
      const secrets = logins().map(loginSecret);
      return secrets.length > 0 ? createHash("sha256").update(secrets.join("\0\0")).digest("hex") : null;
    },
  };
  return { ...provider, isConfigured: () => logins().length > 0 };
};
