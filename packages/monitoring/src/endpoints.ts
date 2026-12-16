import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { TLSSocket } from "node:tls";
import { DEFAULT_CERT_DAYS, ENDPOINT_LIMIT, type EndpointCheck, type EndpointResult } from "./contracts.ts";
import { failure } from "./policy.ts";

const DAY_MS = 86_400_000;
const BODY_LIMIT = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

export const validEndpointId = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9-]{1,40}$/.test(value);

// ---- public address test -------------------------------------------------

const NOT_PUBLIC_V4: readonly [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
const NOT_PUBLIC_V6: readonly [string, number][] = [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96],
];
const blocked = new net.BlockList();
for (const [address, prefix] of NOT_PUBLIC_V4) blocked.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of NOT_PUBLIC_V6) blocked.addSubnet(address, prefix, "ipv6");

/** True only for a globally routable IP literal; anything unparsable is not public. */
export function isPublicAddress(ip: string): boolean {
  if (typeof ip !== "string") return false;
  const kind = net.isIP(ip);
  if (kind === 4) return !blocked.check(ip, "ipv4");
  if (kind !== 6) return false;
  let normal: string;
  try { normal = new URL(`http://[${ip}]/`).hostname; } catch { return false; }
  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(normal);
  if (mapped) {
    const hi = Number.parseInt(mapped[1]!, 16), lo = Number.parseInt(mapped[2]!, 16);
    return isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return !blocked.check(normal.slice(1, -1), "ipv6");
}

// ---- input validation ----------------------------------------------------

const DNS_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;

/** Host (without brackets) and port of a `host:port` target, or undefined. */
function splitTcp(target: string): { host: string; port: number } | undefined {
  if (target.length > 255) return undefined;
  const cut = target.lastIndexOf(":");
  if (cut < 1) return undefined;
  let host = target.slice(0, cut);
  const portText = target.slice(cut + 1);
  if (!/^\d{1,5}$/.test(portText)) return undefined;
  const port = Number(portText);
  if (port < 1 || port > 65535) return undefined;
  if (host.startsWith("[")) {
    if (!host.endsWith("]")) return undefined;
    host = host.slice(1, -1);
    if (net.isIPv6(host)) return { host, port };
    return undefined;
  }
  return DNS_NAME.test(host) ? { host, port } : undefined;
}

function parseHttp(target: string): URL | undefined {
  if (target.length > 500) return undefined;
  let url: URL;
  try { url = new URL(target); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password || !url.hostname) return undefined;
  return url;
}

/** Host of a validated check, brackets removed. */
function hostOf(check: Pick<EndpointCheck, "kind" | "target">): string {
  if (check.kind === "tcp") return splitTcp(check.target)?.host ?? "";
  const hostname = parseHttp(check.target)?.hostname ?? "";
  return hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
}

const bad = (message: string): Error => failure("invalid-input", message);
const present = (value: unknown): boolean => value !== undefined && value !== null;
const intIn = (value: unknown, min: number, max: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

export function parseEndpoints(value: unknown, kept: readonly EndpointCheck[], network: "public" | "any"): EndpointCheck[] {
  if (!Array.isArray(value)) throw bad("Endpoints must be a list");
  if (value.length > ENDPOINT_LIMIT) throw bad(`Use at most ${ENDPOINT_LIMIT} endpoints`);
  const seen = new Set<string>();
  const out: EndpointCheck[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("Invalid endpoint");
    const item = raw as Record<string, unknown>;
    if (!validEndpointId(item.id)) throw bad("Invalid endpoint id: use lowercase letters, digits and dashes");
    if (seen.has(item.id)) throw bad("Endpoint ids must be unique");
    seen.add(item.id);
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (name.length < 1 || name.length > 80) throw bad("Endpoint name must be 1–80 characters");
    const kind = item.kind;
    if (kind !== "http" && kind !== "tcp") throw bad("Endpoint kind must be http or tcp");
    const target = item.target;
    if (typeof target !== "string") throw bad("Endpoint address is required");
    if (kind === "http" ? !parseHttp(target) : !splitTcp(target)) {
      throw bad(kind === "http" ? "Use an http:// or https:// address without a user name or password" : "Use host:port with a port from 1 to 65535");
    }
    if (typeof item.enabled !== "boolean") throw bad("Endpoint enabled must be true or false");
    const check: EndpointCheck = { id: item.id, name, kind, target, enabled: item.enabled };
    if (kind === "http") {
      if (present(item.expectStatus)) {
        if (!intIn(item.expectStatus, 100, 599)) throw bad("Expected status must be 100–599");
        check.expectStatus = item.expectStatus;
      }
      if (present(item.expectText)) {
        if (typeof item.expectText !== "string" || item.expectText.length < 1 || item.expectText.length > 200) throw bad("Expected text must be 1–200 characters");
        check.expectText = item.expectText;
      }
    }
    if (present(item.slowMs)) {
      if (!intIn(item.slowMs, 100, 60_000)) throw bad("Slow limit must be 100–60000 ms");
      check.slowMs = item.slowMs;
    }
    if (kind === "http" && present(item.certDays)) {
      if (!intIn(item.certDays, 0, 365)) throw bad("Certificate warning must be 0–365 days");
      check.certDays = item.certDays;
    }
    // The browser's own `network` is ignored: an unchanged check keeps what is stored.
    const before = kept.find((entry) => entry.id === check.id && entry.kind === check.kind && entry.target === check.target);
    check.network = before?.network ?? network;
    if (check.network === "public") {
      const host = hostOf(check).toLowerCase();
      if (host === "localhost" || host.endsWith(".localhost") || (net.isIP(host) && !isPublicAddress(host))) {
        throw failure("forbidden", "Only the instance owner can check loopback or private addresses");
      }
    }
    out.push(check);
  }
  return out;
}

// ---- checking ------------------------------------------------------------

type Lookup = typeof dns.lookup;
const BLOCKED_CODE = "POLYTH_BLOCKED";
const TLS_CODES = /^(CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_|ERR_TLS_|ERR_SSL_|HOSTNAME_MISMATCH|EPROTO)/;

/** A `lookup` that resolves, then refuses a non-public answer, so the address validated is the one connected. */
function pinnedLookup(inner: Lookup, network: "public" | "any" | undefined): net.LookupFunction {
  return (hostname, options, callback) => {
    const wantAll = Boolean((options as { all?: boolean })?.all);
    const done = (err: NodeJS.ErrnoException | null, answer?: string | dns.LookupAddress[], family?: number) => {
      if (err) return (callback as (...args: unknown[]) => void)(err);
      const list: dns.LookupAddress[] = Array.isArray(answer)
        ? answer
        : [{ address: String(answer), family: family ?? net.isIP(String(answer)) }];
      if (!list.length) return (callback as (...args: unknown[]) => void)(Object.assign(new Error("No address"), { code: "ENOTFOUND" }));
      if (network !== "any" && !list.every((entry) => isPublicAddress(entry.address))) {
        return (callback as (...args: unknown[]) => void)(Object.assign(new Error("Address not allowed"), { code: BLOCKED_CODE }));
      }
      if (wantAll) return (callback as (...args: unknown[]) => void)(null, list);
      return (callback as (...args: unknown[]) => void)(null, list[0]!.address, list[0]!.family);
    };
    (inner as unknown as (h: string, o: object, cb: typeof done) => void)(hostname, { ...(options as object), all: true }, done);
  };
}

function reasonOf(err: unknown): string {
  const queue: unknown[] = [err];
  for (let i = 0; i < queue.length && i < 8; i++) {
    const item = queue[i] as { code?: unknown; errors?: unknown[] } | undefined;
    const code = typeof item?.code === "string" ? item.code : "";
    if (code === BLOCKED_CODE) return "blocked";
    if (code === "POLYTH_TIMEOUT" || code === "ETIMEDOUT") return "timeout";
    if (code === "ECONNREFUSED") return "refused";
    if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_NONAME" || code === "EAI_FAIL") return "dns";
    if (TLS_CODES.test(code)) return "tls";
    if (Array.isArray(item?.errors)) queue.push(...item.errors);
  }
  return "error";
}

export interface CheckOptions {
  timeoutMs?: number;
  now?: () => number;
  lookup?: Lookup;
}

export async function checkEndpoint(check: EndpointCheck, opts: CheckOptions = {}): Promise<EndpointResult> {
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const started = now();
  const result = (state: EndpointResult["state"], extra: Partial<EndpointResult> = {}): EndpointResult => ({ id: check.id, checkedAt: started, state, ...extra });
  const down = (reason: string, extra: Partial<EndpointResult> = {}) => result("down", { reason, ...extra });
  try {
    const host = hostOf(check);
    if (!host) return down("error");
    if (check.network !== "any" && net.isIP(host) && !isPublicAddress(host)) return down("blocked");
    const lookup = pinnedLookup(opts.lookup ?? dns.lookup, check.network);
    const settle = (latencyMs: number, extra: Partial<EndpointResult>): EndpointResult => {
      const expires = extra.certExpiresAt;
      const days = check.certDays ?? DEFAULT_CERT_DAYS;
      if (expires !== undefined && days > 0 && expires - now() < days * DAY_MS) return result("cert", { ...extra, latencyMs, reason: "certificate" });
      if (check.slowMs !== undefined && latencyMs > check.slowMs) return result("slow", { ...extra, latencyMs, reason: "slow" });
      return result("up", { ...extra, latencyMs });
    };
    return check.kind === "tcp"
      ? await probeTcp(check, host, lookup, timeoutMs, now, started, settle, down)
      : await probeHttp(check, lookup, timeoutMs, now, started, settle, down);
  } catch (err) {
    return down(reasonOf(err));
  }
}

type Settle = (latencyMs: number, extra: Partial<EndpointResult>) => EndpointResult;
type Down = (reason: string, extra?: Partial<EndpointResult>) => EndpointResult;

function probeTcp(check: EndpointCheck, host: string, lookup: net.LookupFunction, timeoutMs: number, now: () => number, started: number, settle: Settle, down: Down): Promise<EndpointResult> {
  const { port } = splitTcp(check.target)!;
  return new Promise((resolve) => {
    let finished = false;
    const socket = net.connect({ host, port, lookup });
    const finish = (value: EndpointResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(down("timeout")), timeoutMs);
    socket.once("connect", () => finish(settle(now() - started, {})));
    socket.once("error", (err) => finish(down(reasonOf(err))));
  });
}

function probeHttp(check: EndpointCheck, lookup: net.LookupFunction, timeoutMs: number, now: () => number, started: number, settle: Settle, down: Down): Promise<EndpointResult> {
  const url = parseHttp(check.target)!;
  const secure = url.protocol === "https:";
  return new Promise((resolve) => {
    let finished = false;
    const finish = (value: EndpointResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      req.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(down("timeout")), timeoutMs);
    const req = (secure ? https : http).request(url, {
      method: "GET", agent: false, lookup, headers: { "User-Agent": "Polyth-Monitoring", Accept: "*/*" },
    }, (res) => {
      const latencyMs = now() - started;
      const status = res.statusCode ?? 0;
      let certExpiresAt: number | undefined;
      if (secure) {
        const valid = (res.socket as TLSSocket).getPeerCertificate?.()?.valid_to;
        const parsed = valid ? Date.parse(valid) : NaN;
        if (Number.isFinite(parsed)) certExpiresAt = parsed;
      }
      const extra: Partial<EndpointResult> = { status, ...(certExpiresAt !== undefined ? { certExpiresAt } : {}) };
      const matches = check.expectStatus !== undefined ? status === check.expectStatus : status >= 200 && status <= 399;
      if (!matches) return finish(down(`status ${status}`, { ...extra, latencyMs }));
      if (!check.expectText) return finish(settle(latencyMs, extra));
      const chunks: Buffer[] = [];
      let size = 0;
      const verdict = () => {
        const text = Buffer.concat(chunks).toString("utf8");
        finish(text.includes(check.expectText!) ? settle(latencyMs, extra) : down("text missing", { ...extra, latencyMs }));
      };
      res.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= BODY_LIMIT) verdict();
      });
      res.once("end", verdict);
      res.once("error", (err) => finish(down(reasonOf(err), extra)));
      res.once("close", verdict);
    });
    req.once("error", (err) => finish(down(reasonOf(err))));
    req.end();
  });
}

// ---- prompt line ---------------------------------------------------------

export function describeEndpoint(check: EndpointCheck, result: EndpointResult | undefined): string {
  const head = `${check.name} (${check.target})`;
  if (!result) return `${head}: not checked yet`;
  const ms = result.latencyMs !== undefined ? `, ${Math.round(result.latencyMs)} ms` : "";
  if (result.state === "up") return `${head}: up${ms}`;
  if (result.state === "slow") return `${head}: slow${ms}`;
  if (result.state === "cert") {
    if (result.certExpiresAt === undefined) return `${head}: certificate expires soon`;
    const left = result.certExpiresAt - result.checkedAt;
    if (left <= 0) return `${head}: certificate expired`;
    const days = Math.ceil(left / DAY_MS);
    return `${head}: certificate expires in ${days} ${days === 1 ? "day" : "days"}`;
  }
  return `${head}: ${result.reason ?? "down"}`;
}

// ---- cache + scheduler ---------------------------------------------------

export interface EndpointMonitorOptions {
  check?: typeof checkEndpoint;
  now?: () => number;
  maxAgeMs?: number;
  concurrency?: number;
}

export function createEndpointMonitor(opts: EndpointMonitorOptions = {}) {
  const run = opts.check ?? checkEndpoint;
  const now = opts.now ?? Date.now;
  const maxAge = opts.maxAgeMs ?? 50_000;
  const limit = Math.max(1, Math.floor(opts.concurrency ?? 4));
  const cache = new Map<string, Map<string, { result: EndpointResult; at: number }>>();
  const inflight = new Map<string, Promise<void>>();
  let epoch = 0;
  let active = 0;
  const waiting: (() => void)[] = [];

  const entryKey = (check: EndpointCheck) => `${check.id}\0${check.kind}\0${check.target}`;
  const acquire = async () => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };

  const results = (key: string, checks: readonly EndpointCheck[]): EndpointResult[] => {
    const entries = cache.get(key);
    const out: EndpointResult[] = [];
    if (!entries) return out;
    for (const check of checks) {
      if (!check.enabled) continue;
      const hit = entries.get(entryKey(check));
      if (hit) out.push(hit.result);
    }
    return out;
  };

  const start = (key: string, check: EndpointCheck): Promise<void> => {
    const flight = `${key}\0${entryKey(check)}`;
    const existing = inflight.get(flight);
    if (existing) return existing;
    const born = epoch;
    const job = (async () => {
      await acquire();
      try {
        const result = await run(check);
        if (born === epoch) {
          let entries = cache.get(key);
          if (!entries) cache.set(key, (entries = new Map()));
          entries.set(entryKey(check), { result, at: now() });
        }
      } catch {
        // A failing check keeps the previous result.
      } finally {
        release();
        inflight.delete(flight);
      }
    })();
    inflight.set(flight, job);
    return job;
  };

  const refresh = async (key: string, checks: readonly EndpointCheck[]): Promise<EndpointResult[]> => {
    const entries = cache.get(key);
    const jobs: Promise<void>[] = [];
    for (const check of checks) {
      if (!check.enabled) continue;
      const hit = entries?.get(entryKey(check));
      if (hit && now() - hit.at < maxAge) continue;
      jobs.push(start(key, check));
    }
    await Promise.all(jobs);
    return results(key, checks);
  };

  return {
    results,
    refresh,
    forget(key: string): void { cache.delete(key); epoch++; },
    clear(): void { cache.clear(); epoch++; },
  };
}
