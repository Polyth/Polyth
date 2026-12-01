// Declared limit sources ("recipes"). A source the host has no adapter for is
// described as data: one HTTP request, where its credential comes from, and
// where the answer keeps its windows and balances. No code runs: the server
// makes the request, maps the named fields through the same window builder the
// built-in adapters use (`mapProviderUsage`), and the credential never leaves
// the server except to the declared origin.
//
// Recipes come from the instance owner's `limits-providers.json` and from
// trusted server packages (`usage-limit-sources` service). Both may read host
// harness logins; that is why neither is open to a sandboxed package.
//
// The first version of this file only knew endpoints that already answer with
// `QuotaWindow[]` (`windowsPath`, `bearerEnv`); those specs keep working.
import type { QuotaSnapshot, QuotaWindow } from "@polyth/contracts";
import type { QuotaProvider } from "./limits.ts";
import { mapProviderUsage, type ProviderUsageWindow } from "./ocWindows.ts";
import {
  numberValue,
  objectValue,
  providerLogins,
  resolveQuotaRuntime,
  stringValue,
  type QuotaDiscoveryOptions,
  type QuotaRuntime,
} from "./opencodeAuth.ts";

type Unit = QuotaWindow["unit"];

/** Where one window's numbers sit in the answer. Every field is a dot path
 *  (`data.limits.0.used`); with `each`, paths are relative to each item. */
export interface LimitRecipeWindow {
  id: string;
  label?: string;
  /** Path to an array; one window per item, its id suffixed by `idPath`'s value. */
  each?: string;
  idPath?: string;
  labelPath?: string;
  usedPercent?: string;
  remainingPercent?: string;
  used?: string;
  limit?: string;
  remaining?: string;
  /** Epoch seconds/milliseconds or an ISO date. */
  resetAt?: string;
  /** The window's length: a number of seconds, or a path to one. */
  windowSeconds?: number | string;
  unit?: Unit;
  /** Multiplies `used`, `limit` and `remaining` (0.01 turns cents into units). */
  scale?: number;
}

/** A balance: an amount left that does not reset (credits, prepaid money). */
export interface LimitRecipeBalance {
  id: string;
  label?: string;
  amount: string;
  unit?: Unit;
  scale?: number;
  /** Shown beside the amount, e.g. `USD`. */
  currency?: string;
}

export interface LimitRecipeCredential {
  /** Keys of a host harness login (OpenCode `auth.json`, then Pi's), tried in
   *  order; a refused one moves on to the next. */
  login?: string[];
  /** Server environment variable holding the secret; read before `login`. */
  env?: string;
  /** Header that carries it; `Authorization` by default. */
  header?: string;
  /** Put before the secret; `Bearer ` when the header is `Authorization`. */
  prefix?: string;
}

export interface HttpQuotaProviderSpec {
  id: string;
  url: string;
  /** Display name of the source card. */
  name?: string;
  method?: "GET" | "POST";
  /** JSON body of a POST. */
  body?: unknown;
  /** Static request headers. Never a secret: use `credential`. */
  headers?: Record<string, string>;
  credential?: LimitRecipeCredential;
  /** @deprecated `credential: { env }`. */
  bearerEnv?: string;
  accountLabel?: string;
  /** Path to the account or plan name in the answer. */
  accountLabelPath?: string;
  /** The answer already holds `QuotaWindow[]` at this path (first version). */
  windowsPath?: string;
  windows?: LimitRecipeWindow[];
  balances?: LimitRecipeBalance[];
}

export interface HttpQuotaProviderOptions {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** The harness login stores; tests point it at fixtures. */
  discovery?: QuotaDiscoveryOptions;
}

/** A declared source and what the Limits service needs to show it. */
export interface DeclaredQuotaProvider extends QuotaProvider {
  name?: string;
}

const MAX_ANSWER_BYTES = 1024 * 1024;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
const UNITS: readonly Unit[] = ["tokens", "requests", "currency", "percent"];

const isStringMap = (value: unknown): value is Record<string, string> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  Object.values(value).every((v) => typeof v === "string");

const isLoopback = (url: URL): boolean =>
  url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";

/** A harness login is a shared host secret: it only travels over TLS (or to this machine). */
const credentialUsesLogin = (spec: Pick<HttpQuotaProviderSpec, "credential">): boolean =>
  Boolean(spec.credential?.login?.length);

const parseWindow = (raw: unknown, at: string): LimitRecipeWindow => {
  const entry = objectValue(raw);
  if (!entry) throw new Error(`${at}: must be an object`);
  const id = stringValue(entry.id);
  if (!id || !/^[A-Za-z0-9._:/-]{1,64}$/.test(id)) throw new Error(`${at}: id must be a short slug`);
  const out: LimitRecipeWindow = { id };
  for (const field of ["label", "each", "idPath", "labelPath", "usedPercent", "remainingPercent", "used", "limit", "remaining", "resetAt"] as const) {
    if (entry[field] === undefined) continue;
    const value = stringValue(entry[field]);
    if (value === null) throw new Error(`${at}: ${field} must be a string`);
    out[field] = value;
  }
  if (entry.windowSeconds !== undefined) {
    if (typeof entry.windowSeconds === "number" && entry.windowSeconds > 0) out.windowSeconds = entry.windowSeconds;
    else if (typeof entry.windowSeconds === "string" && entry.windowSeconds.trim()) out.windowSeconds = entry.windowSeconds;
    else throw new Error(`${at}: windowSeconds must be seconds or a path`);
  }
  if (entry.unit !== undefined) {
    if (!UNITS.includes(entry.unit as Unit)) throw new Error(`${at}: unit must be one of ${UNITS.join(", ")}`);
    out.unit = entry.unit as Unit;
  }
  if (entry.scale !== undefined) {
    if (typeof entry.scale !== "number" || !Number.isFinite(entry.scale) || entry.scale <= 0) throw new Error(`${at}: scale must be a positive number`);
    out.scale = entry.scale;
  }
  if (!out.usedPercent && !out.remainingPercent && !(out.limit && (out.used || out.remaining))) {
    throw new Error(`${at}: needs usedPercent, remainingPercent, or limit with used or remaining`);
  }
  if (out.idPath && !out.each) throw new Error(`${at}: idPath needs each`);
  return out;
};

const parseBalance = (raw: unknown, at: string): LimitRecipeBalance => {
  const entry = objectValue(raw);
  if (!entry) throw new Error(`${at}: must be an object`);
  const id = stringValue(entry.id);
  if (!id || !/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error(`${at}: id must be a short slug`);
  const amount = stringValue(entry.amount);
  if (!amount) throw new Error(`${at}: amount must be a path`);
  const out: LimitRecipeBalance = { id, amount };
  if (entry.label !== undefined) out.label = stringValue(entry.label) ?? (() => { throw new Error(`${at}: label must be a string`); })();
  if (entry.currency !== undefined) {
    const currency = stringValue(entry.currency);
    if (!currency || !/^[A-Za-z]{3}$/.test(currency)) throw new Error(`${at}: currency must be a 3-letter code`);
    out.currency = currency.toUpperCase();
  }
  if (entry.unit !== undefined) {
    if (!UNITS.includes(entry.unit as Unit)) throw new Error(`${at}: unit must be one of ${UNITS.join(", ")}`);
    out.unit = entry.unit as Unit;
  }
  if (entry.scale !== undefined) {
    if (typeof entry.scale !== "number" || !Number.isFinite(entry.scale) || entry.scale <= 0) throw new Error(`${at}: scale must be a positive number`);
    out.scale = entry.scale;
  }
  return out;
};

const parseCredential = (raw: unknown, at: string): LimitRecipeCredential => {
  const entry = objectValue(raw);
  if (!entry) throw new Error(`${at}: credential must be an object`);
  const out: LimitRecipeCredential = {};
  if (entry.login !== undefined) {
    const list = Array.isArray(entry.login) ? entry.login : [entry.login];
    if (list.length === 0 || list.length > 8 || !list.every((key) => typeof key === "string" && SLUG.test(key))) {
      throw new Error(`${at}: credential.login must name one to eight login keys`);
    }
    out.login = list as string[];
  }
  if (entry.env !== undefined) {
    if (typeof entry.env !== "string" || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(entry.env)) throw new Error(`${at}: credential.env must be an environment variable name`);
    out.env = entry.env;
  }
  if (!out.login && !out.env) throw new Error(`${at}: credential needs login or env`);
  if (entry.header !== undefined) {
    if (typeof entry.header !== "string" || !HEADER.test(entry.header)) throw new Error(`${at}: credential.header must be a header name`);
    out.header = entry.header;
  }
  if (entry.prefix !== undefined) {
    if (typeof entry.prefix !== "string" || entry.prefix.length > 32 || /[\r\n]/.test(entry.prefix)) throw new Error(`${at}: credential.prefix must be a short string`);
    out.prefix = entry.prefix;
  }
  return out;
};

/** Validates one recipe. Throws with `at` on the first malformed field, so a
 *  misconfiguration surfaces where it was declared instead of as a silent gap. */
export function parseQuotaProviderSpec(raw: unknown, at = "quota provider"): HttpQuotaProviderSpec {
  const entry = objectValue(raw) as (Partial<Record<keyof HttpQuotaProviderSpec, unknown>> | null);
  if (!entry) throw new Error(`${at}: must be an object`);
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (!id) throw new Error(`${at}: missing id`);
  if (typeof entry.url !== "string" || !/^https?:\/\//.test(entry.url)) throw new Error(`${at}: url must be http(s)`);
  let url: URL;
  try {
    url = new URL(entry.url);
  } catch {
    throw new Error(`${at}: url is not a URL`);
  }
  if (url.username || url.password) throw new Error(`${at}: url must not carry credentials`);
  if (entry.headers !== undefined && !isStringMap(entry.headers)) throw new Error(`${at}: headers must be a string map`);
  for (const field of ["bearerEnv", "accountLabel", "accountLabelPath", "windowsPath", "name"] as const) {
    if (entry[field] !== undefined && typeof entry[field] !== "string") throw new Error(`${at}: ${field} must be a string`);
  }
  if (entry.method !== undefined && entry.method !== "GET" && entry.method !== "POST") throw new Error(`${at}: method must be GET or POST`);
  if (entry.body !== undefined && entry.method !== "POST") throw new Error(`${at}: body needs method POST`);
  const credential = entry.credential !== undefined ? parseCredential(entry.credential, at) : undefined;
  if (credential?.login && url.protocol !== "https:" && !isLoopback(url)) {
    throw new Error(`${at}: a harness login is only sent over https`);
  }
  if (entry.windows !== undefined && !Array.isArray(entry.windows)) throw new Error(`${at}: windows must be an array`);
  if (entry.balances !== undefined && !Array.isArray(entry.balances)) throw new Error(`${at}: balances must be an array`);
  const windows = (entry.windows as unknown[] | undefined)?.map((window, index) => parseWindow(window, `${at} window [${index}]`));
  const balances = (entry.balances as unknown[] | undefined)?.map((balance, index) => parseBalance(balance, `${at} balance [${index}]`));
  if ((windows || balances) && entry.windowsPath !== undefined) throw new Error(`${at}: windowsPath and windows/balances exclude each other`);
  const name = typeof entry.name === "string" ? entry.name.trim().slice(0, 64) : "";
  return {
    id,
    url: entry.url,
    ...(name ? { name } : {}),
    ...(entry.method ? { method: entry.method as "GET" | "POST" } : {}),
    ...(entry.body !== undefined ? { body: entry.body } : {}),
    ...(entry.headers ? { headers: entry.headers as Record<string, string> } : {}),
    ...(credential ? { credential } : {}),
    ...(entry.bearerEnv ? { bearerEnv: entry.bearerEnv as string } : {}),
    ...(entry.accountLabel ? { accountLabel: entry.accountLabel as string } : {}),
    ...(entry.accountLabelPath ? { accountLabelPath: entry.accountLabelPath as string } : {}),
    ...(entry.windowsPath ? { windowsPath: entry.windowsPath as string } : {}),
    ...(windows?.length ? { windows } : {}),
    ...(balances?.length ? { balances } : {}),
  };
}

/** Validate the quota-providers config file contents. Accepts a bare array or
 *  { providers: [...] }. Throws with the entry index on the first malformed
 *  spec so misconfiguration surfaces at boot instead of as silent absence. */
export function parseQuotaProviderSpecs(raw: unknown): HttpQuotaProviderSpec[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { providers?: unknown })?.providers)
      ? (raw as { providers: unknown[] }).providers
      : null;
  if (!list) throw new Error("quota providers config must be an array or { providers: [...] }");
  const out: HttpQuotaProviderSpec[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i++) {
    const spec = parseQuotaProviderSpec(list[i], `quota provider [${i}]`);
    if (seen.has(spec.id)) throw new Error(`quota provider [${i}]: duplicate id "${spec.id}"`);
    seen.add(spec.id);
    out.push(spec);
  }
  return out;
}

/** Reads a dot path; a numeric segment indexes an array. */
export const readPath = (root: unknown, path: string | undefined): unknown => {
  if (!path) return root;
  let node: unknown = root;
  for (const key of path.split(".")) {
    if (Array.isArray(node) && /^\d+$/.test(key)) node = node[Number(key)];
    else if (typeof node === "object" && node !== null && !Array.isArray(node)) node = (node as Record<string, unknown>)[key];
    else return undefined;
  }
  return node;
};

const scaled = (value: unknown, scale: number | undefined): number | null => {
  const number = numberValue(value);
  return number === null ? null : number * (scale ?? 1);
};

const windowFrom = (item: unknown, recipe: LimitRecipeWindow, root: unknown): ProviderUsageWindow | null => {
  const limit = scaled(readPath(item, recipe.limit), recipe.scale);
  const used = scaled(readPath(item, recipe.used), recipe.scale);
  const remaining = scaled(readPath(item, recipe.remaining), recipe.scale);
  const usedPercent = numberValue(readPath(item, recipe.usedPercent));
  const remainingPercent = numberValue(readPath(item, recipe.remainingPercent));
  const seconds = typeof recipe.windowSeconds === "number"
    ? recipe.windowSeconds
    : numberValue(readPath(item, recipe.windowSeconds) ?? readPath(root, recipe.windowSeconds));
  const resetAt = readPath(item, recipe.resetAt) ?? (recipe.each ? readPath(root, recipe.resetAt) : undefined);
  const label = (recipe.labelPath ? stringValue(readPath(item, recipe.labelPath)) : null) ?? recipe.label;
  const common = {
    ...(label ? { label } : {}),
    ...(typeof resetAt === "number" || typeof resetAt === "string" ? { resetAt } : {}),
    ...(seconds !== null && seconds > 0 ? { windowSeconds: seconds } : {}),
  };
  if (limit !== null && limit >= 0 && (used !== null || remaining !== null)) {
    const spent = used ?? Math.max(0, limit - (remaining ?? 0));
    if (recipe.unit === "percent") return { ...common, usedPercent: limit > 0 ? (spent / limit) * 100 : 0 };
    return { ...common, used: spent, limit, unit: recipe.unit ?? "requests" };
  }
  if (usedPercent !== null) return { ...common, usedPercent };
  if (remainingPercent !== null) return { ...common, usedPercent: 100 - remainingPercent };
  return null;
};

/** The answer's windows and balances as the provider-usage shape every
 *  built-in adapter produces, so the formatted rows cannot differ. */
export function mapRecipeAnswer(spec: HttpQuotaProviderSpec, body: unknown): QuotaWindow[] {
  const windows: Record<string, ProviderUsageWindow> = {};
  for (const recipe of spec.windows ?? []) {
    if (recipe.each) {
      const items = readPath(body, recipe.each);
      if (!Array.isArray(items)) continue;
      items.slice(0, 32).forEach((item, index) => {
        const suffix = recipe.idPath ? stringValue(readPath(item, recipe.idPath)) ?? String(readPath(item, recipe.idPath) ?? index) : String(index);
        const mapped = windowFrom(item, recipe, body);
        if (mapped) windows[`${recipe.id}-${suffix.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 48)}`] = mapped;
      });
      continue;
    }
    const mapped = windowFrom(body, recipe, body);
    if (mapped) windows[recipe.id] = mapped;
  }
  for (const balance of spec.balances ?? []) {
    const amount = scaled(readPath(body, balance.amount), balance.scale);
    if (amount === null) continue;
    // A balance is a window that never resets and has nothing used; the
    // `balance` id is what tells the Limits service it is one.
    const id = /balance|credit|available/i.test(balance.id) ? balance.id : `${balance.id}_balance`;
    const unit = balance.unit ?? (balance.currency ? "currency" : "requests");
    windows[id] = {
      label: balance.label ?? "Balance",
      used: 0,
      limit: Math.max(0, amount),
      unit,
      ...(balance.currency ? { valueLabel: `${Math.max(0, amount).toFixed(2)} ${balance.currency}` } : {}),
    };
  }
  return mapProviderUsage({ windows });
}

class LoginRefused extends Error {}

const readAnswer = async (response: Response): Promise<unknown> => {
  const declared = Number(response.headers?.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) throw new Error("usage answer is too large");
  // A `fetchImpl` stand-in may offer only `json()`.
  if (typeof response.text !== "function") return response.json() as Promise<unknown>;
  const text = await response.text();
  if (text.length > MAX_ANSWER_BYTES) throw new Error("usage answer is too large");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("usage answer is not JSON");
  }
};

export function createHttpQuotaProvider(
  spec: HttpQuotaProviderSpec,
  opts: HttpQuotaProviderOptions = {},
): DeclaredQuotaProvider {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const label = spec.name ?? spec.id;
  let runtime: QuotaRuntime | undefined;
  const loginRuntime = () => runtime ??= resolveQuotaRuntime({ env, ...opts.discovery });

  /** Every secret to try, in order; `[null]` when the source needs none. */
  const secrets = (): (string | null)[] => {
    const envName = spec.credential?.env ?? spec.bearerEnv;
    const fromEnv = envName ? stringValue(env[envName]) : null;
    const logins = spec.credential?.login?.flatMap((key) => providerLogins(loginRuntime(), key, ["key", "token", "access"])) ?? [];
    const all = [...(fromEnv ? [fromEnv] : []), ...logins].filter((value, index, list) => list.indexOf(value) === index);
    if (all.length > 0) return all;
    if (envName && !spec.credential?.login) throw new Error(`credential env var ${envName} is not set`);
    if (spec.credential) throw new Error(`${label} is not signed in on this host`);
    return [null];
  };

  const request = async (secret: string | null, signal: AbortSignal): Promise<unknown> => {
    const headers: Record<string, string> = { accept: "application/json", ...spec.headers };
    if (spec.body !== undefined) headers["content-type"] = "application/json";
    if (secret !== null) {
      const header = spec.credential?.header ?? "Authorization";
      const prefix = spec.credential?.prefix ?? (header.toLowerCase() === "authorization" ? "Bearer " : "");
      headers[header.toLowerCase()] = `${prefix}${secret}`;
    }
    let response: Response;
    try {
      response = await fetchImpl(spec.url, {
        method: spec.method ?? "GET",
        headers,
        ...(spec.body !== undefined ? { body: JSON.stringify(spec.body) } : {}),
        // A credential goes to the declared origin and nowhere a redirect points.
        ...(secret !== null ? { redirect: "error" as const } : {}),
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new Error(`${label} usage request failed`);
    }
    if (secret !== null && (response.status === 401 || response.status === 403)) {
      throw new LoginRefused(`${label} key rejected`);
    }
    if (!response.ok) throw new Error(`quota endpoint answered HTTP ${response.status}`);
    return readAnswer(response);
  };

  const snapshotOf = (body: unknown): QuotaSnapshot => {
    const labelled = spec.accountLabel
      ?? (spec.accountLabelPath ? stringValue(readPath(body, spec.accountLabelPath)) : null)
      ?? stringValue((body as { accountLabel?: unknown } | null)?.accountLabel)
      ?? undefined;
    let windows: QuotaWindow[];
    if (spec.windows || spec.balances) {
      windows = mapRecipeAnswer(spec, body);
      // An answer the recipe cannot read is an error, never an empty card.
      if (windows.length === 0) throw new Error(`${label} answered without the declared usage fields`);
    } else {
      const located = spec.windowsPath ? readPath(body, spec.windowsPath)
        : Array.isArray(body) ? body : (body as { windows?: unknown } | null)?.windows;
      if (!Array.isArray(located)) throw new Error("quota endpoint did not return a windows array");
      windows = located as QuotaWindow[];
    }
    return {
      providerId: spec.id,
      ...(labelled ? { accountLabel: labelled } : {}),
      windows,
      fetchedAt: now(),
      stale: false,
    };
  };

  return {
    id: spec.id,
    ...(spec.name ? { name: spec.name } : {}),
    async fetch(signal: AbortSignal): Promise<QuotaSnapshot> {
      let refused: Error | null = null;
      for (const secret of secrets()) {
        try {
          return snapshotOf(await request(secret, signal));
        } catch (error) {
          if (!(error instanceof LoginRefused)) throw error;
          refused ??= error;
        }
      }
      throw refused ?? new Error(`${label} is not signed in on this host`);
    },
  };
}
