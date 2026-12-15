// Joining another Polyth server by its HTTPS address. This package's own
// transport: it signs in to the other server with the command-line device flow
// (`/api/auth/cli/device`, profile `joined-server`), so the person approves on
// the OTHER server and this server then holds one bearer token for them.
//
//   <rootDir>/<sha256(userId) 32>/address.json   0600 in a 0700 directory
//
// The token never leaves this file except as the `Authorization` header of an
// endpoint the core opens: it is in no DTO, route answer, log line or error.
// The device code is a secret too and lives in memory only.
//
// `confirm` waits up to a minute for the other server's decision and then
// answers the retryable error `authorization-pending` (HTTP 409) so the UI
// calls it again; the attempt stays valid until the device code expires.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import type {
  JoinedEndpoint,
  JoinedJoinAttempt,
  JoinedJoinContext,
  JoinedTransport,
  JoinedTransportConnection,
  JoinedTransportState,
} from "@polyth/plugins";
import { cleanServerName } from "./serverName.ts";
import { assertAllowed, bareHost, classifyAddress, pinnedLookup, vetLiteralHost, type Resolver } from "./outbound.ts";

const MAX_ATTEMPTS = 5;
const MAX_CONNECTIONS = 32;
const REQUEST_MS = 15_000;
const WAIT_MS = 60_000;
const ANSWER_LIMIT = 256 * 1024;
const CONNECTION_ID = /^adr_[0-9a-f]{24}$/;
const TOKEN = /^[\x21-\x7e]{8,4096}$/;

const refusal = (status: number, code: string, message: string): Error =>
  Object.assign(new Error(message), { status, code });

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, limit = 200): string => typeof value === "string" ? value.slice(0, limit) : "";

const UNREACHABLE = "That server did not answer. Check the address and that the server is online.";
const NOT_POLYTH = "That address does not look like a Polyth server.";

interface Stored {
  id: string;
  origin: string;
  label: string;
  token: string;
  /** The instance owner joined it: private and local addresses were allowed. */
  allowPrivate: boolean;
}

interface Attempt {
  origin: URL;
  label: string;
  deviceCode: string;
  allowPrivate: boolean;
  expiresAt: number;
  intervalMs: number;
}

export interface AddressTransport extends JoinedTransport {
  /** Forgets every in-memory device code (shutdown). */
  closeAll(): Promise<void>;
}

export interface AddressTransportOptions {
  rootDir: () => string;
  /** TEST SEAM: an extra CA to trust; TLS verification is never turned off. */
  ca?: string;
  /** TEST SEAM: name resolution. */
  resolver?: Resolver;
  requestMs?: number;
  /** TEST SEAM: the longest `confirm` waits, and the poll interval floor. */
  waitMs?: number;
  pollMs?: number;
}

/** Parses what a person typed into an origin. Throws a person-readable refusal. */
export function addressOrigin(input: string): URL {
  const url = URL.parse(input.trim());
  const host = url ? bareHost(url.hostname).toLowerCase() : "";
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (!url || input.length > 2048 || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) {
    throw refusal(400, "address-invalid", "Enter an https:// address, for example https://polyth.example.com.");
  }
  if (url.username || url.password) throw refusal(400, "address-invalid", "The address must not contain a user name or password.");
  return new URL(url.origin);
}

export function createAddressTransport(options: AddressTransportOptions): AddressTransport {
  const requestMs = options.requestMs ?? REQUEST_MS;
  const waitMs = options.waitMs ?? WAIT_MS;
  const attempts = new Map<string, Map<string, Attempt>>();
  const personDir = (userId: string): string => join(options.rootDir(), sha256(userId).slice(0, 32));
  const fileOf = (userId: string): string => join(personDir(userId), "address.json");

  const read = (userId: string): Stored[] => {
    try {
      const list = record(JSON.parse(readFileSync(fileOf(userId), "utf8"))).connections;
      return (Array.isArray(list) ? list : []).map(record).flatMap((item) => {
        const id = text(item.id, 64), origin = text(item.origin, 2048), token = text(item.token, 4096);
        return CONNECTION_ID.test(id) && URL.canParse(origin) && TOKEN.test(token)
          ? [{ id, origin, label: text(item.label, 400), token, allowPrivate: item.allowPrivate === true }] : [];
      });
    } catch {
      return [];
    }
  };

  const write = (userId: string, connections: Stored[]): void => {
    const dir = personDir(userId);
    mkdirSync(options.rootDir(), { recursive: true, mode: 0o700 });
    chmodSync(options.rootDir(), 0o700);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = fileOf(userId);
    const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temp, JSON.stringify({ version: 1, userId, connections }), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  };

  const find = (userId: string, id: string): Stored => {
    const found = read(userId).find((item) => item.id === id);
    if (!found) throw refusal(404, "device-unknown", "unknown server");
    return found;
  };

  const connectionOf = (item: Stored): JoinedTransportConnection => ({ id: item.id, label: item.label, revoked: false });

  /** One bounded request to the other server. Never follows a redirect, never
   *  sends an Origin or Fetch-Metadata header, vets the address on every connect. */
  const call = (origin: URL, input: {
    method: "GET" | "POST";
    path: string;
    json?: unknown;
    bearer?: string;
    allowPrivate: boolean;
    timeoutMs?: number;
  }): Promise<{ status: number; body: Record<string, unknown> }> => new Promise((resolve, reject) => {
    const policy = { allowPrivate: input.allowPrivate };
    const secure = origin.protocol === "https:";
    const host = bareHost(origin.hostname);
    try {
      vetLiteralHost(host, policy);
      // Plain http only to loopback, and loopback is the owner's.
      if (!secure) assertAllowed(classifyAddress(host === "localhost" ? "127.0.0.1" : host), policy);
    } catch (error) {
      reject(error);
      return;
    }
    const payload = input.json === undefined ? null : Buffer.from(JSON.stringify(input.json));
    const settings: RequestOptions = {
      host, port: Number(origin.port || (secure ? 443 : 80)), method: input.method, path: input.path, agent: false,
      signal: AbortSignal.timeout(input.timeoutMs ?? requestMs),
      headers: {
        accept: "application/json",
        ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) }
          : input.method === "POST" ? { "content-length": "0" } : {}),
        ...(input.bearer ? { authorization: `Bearer ${input.bearer}` } : {}),
      },
    };
    if (secure) {
      Object.assign(settings, { lookup: pinnedLookup(policy, options.resolver) });
      if (options.ca) Object.assign(settings, { ca: options.ca });
    } else if (host === "localhost") {
      settings.host = "127.0.0.1";
    }
    const call = (secure ? httpsRequest : httpRequest)(settings);
    call.once("response", (answer) => {
      const chunks: Buffer[] = [];
      let size = 0;
      answer.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > ANSWER_LIMIT) answer.destroy();
        else chunks.push(chunk);
      });
      answer.once("error", () => reject(refusal(502, "address-unreachable", UNREACHABLE)));
      answer.once("end", () => {
        let body: Record<string, unknown> = {};
        try { body = record(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* not JSON */ }
        resolve({ status: answer.statusCode ?? 502, body });
      });
    });
    call.once("error", (error) => {
      const known = (error as { status?: unknown; code?: unknown });
      // A vetting refusal keeps its own explanation; anything else is "unreachable".
      reject(typeof known.status === "number" && typeof known.code === "string"
        ? error : refusal(502, "address-unreachable", UNREACHABLE));
    });
    call.end(payload ?? undefined);
  });

  const policyFor = (context?: JoinedJoinContext): { allowPrivate: boolean } => ({ allowPrivate: context?.instanceOwner === true });

  const inspect = async (origin: URL, allowPrivate: boolean): Promise<string> => {
    const answer = await call(origin, { method: "GET", path: "/api/auth/status", allowPrivate });
    // A Polyth server answers its setup state; anything else is not one.
    if (answer.status !== 200 || typeof answer.body.state !== "string") throw refusal(422, "not-polyth-server", NOT_POLYTH);
    return cleanServerName(answer.body.serverName ?? answer.body.name) || origin.hostname;
  };

  const transport: AddressTransport = {
    kind: "address",

    accepts(input) {
      const url = URL.parse(input.trim());
      if (!url || input.trim().length > 2048 || /\s/.test(input.trim())) return false;
      const host = bareHost(url.hostname).toLowerCase();
      return url.protocol === "https:" || (url.protocol === "http:" && (host === "127.0.0.1" || host === "::1" || host === "localhost"));
    },

    async list(userId) {
      return read(userId).map(connectionOf);
    },

    async open(userId, connectionId): Promise<JoinedEndpoint> {
      const stored = find(userId, connectionId);
      return {
        origin: stored.origin,
        auth: { authorization: `Bearer ${stored.token}` },
        ...(stored.allowPrivate ? { allowPrivateNetwork: true } : {}),
        ...(options.ca ? { ca: options.ca } : {}),
      };
    },

    async status(userId, connectionId): Promise<JoinedTransportState> {
      const stored = find(userId, connectionId);
      try {
        const answer = await call(new URL(stored.origin), { method: "GET", path: "/api/spaces", bearer: stored.token, allowPrivate: stored.allowPrivate });
        if (answer.status === 401) return "revoked";
        return answer.status >= 500 ? "offline" : "connected";
      } catch {
        return "offline";
      }
    },

    async parse(_userId, input, context) {
      const origin = addressOrigin(input);
      return { label: await inspect(origin, policyFor(context).allowPrivate) };
    },

    async begin(userId, input, deviceLabel, context): Promise<JoinedJoinAttempt> {
      const origin = addressOrigin(input);
      const { allowPrivate } = policyFor(context);
      const own = attempts.get(userId) ?? new Map<string, Attempt>();
      attempts.set(userId, own);
      for (const [id, attempt] of own) if (attempt.expiresAt <= Date.now()) own.delete(id);
      if (own.size >= MAX_ATTEMPTS) throw refusal(429, "request-rate-limited", "Too many pairings are waiting. Cancel one first.");
      if (read(userId).length >= MAX_CONNECTIONS) throw refusal(409, "too-many-servers", "You joined the most servers allowed.");
      const label = await inspect(origin, allowPrivate);
      // No Origin / Sec-Fetch-Site: the endpoint refuses browser-originated calls.
      const answer = await call(origin, {
        method: "POST", path: "/api/auth/cli/device", json: { label: deviceLabel, profile: "joined-server" }, allowPrivate,
      });
      const { deviceCode, userCode, verificationPath } = answer.body;
      if (answer.status === 429) throw refusal(429, "request-rate-limited", "That server is busy with other sign-ins. Try again in a few minutes.");
      if (answer.status !== 200 || typeof deviceCode !== "string" || !deviceCode || typeof userCode !== "string" || !userCode
        || typeof verificationPath !== "string" || !verificationPath.startsWith("/") || verificationPath.startsWith("//")) {
        throw refusal(502, "address-unreachable", "That server does not allow joining this way. It may be older than this Polyth.");
      }
      const expiresIn = Number(answer.body.expiresIn);
      const interval = Number(answer.body.interval);
      const verification = new URL(verificationPath, origin);
      verification.searchParams.set("code", userCode);
      const attemptId = randomBytes(16).toString("hex");
      const expiresAt = Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? Math.min(expiresIn, 1800) : 600) * 1000;
      own.set(attemptId, {
        origin, label, deviceCode, allowPrivate, expiresAt,
        intervalMs: Math.max(options.pollMs ?? 1000, Number.isFinite(interval) ? Math.min(interval, 30) * 1000 : 3000),
      });
      return {
        attemptId,
        transport: "address",
        step: "approve-elsewhere",
        // The user code and where to enter it are meant to be shown; the device code never is.
        detail: { userCode, verificationUrl: verification.toString(), serverLabel: label },
        expiresAt,
      };
    },

    async confirm(userId, attemptId): Promise<JoinedTransportConnection> {
      const own = attempts.get(userId);
      const attempt = own?.get(attemptId);
      if (!own || !attempt) throw refusal(404, "not-found", "unknown pairing");
      const deadline = Math.min(Date.now() + waitMs, attempt.expiresAt);
      for (;;) {
        if (own.get(attemptId) !== attempt) throw refusal(409, "pairing-cancelled", "The pairing was cancelled.");
        let answer: Awaited<ReturnType<typeof call>>;
        try {
          answer = await call(attempt.origin, {
            method: "POST", path: "/api/auth/cli/device/token", json: { deviceCode: attempt.deviceCode }, allowPrivate: attempt.allowPrivate,
          });
        } catch (error) {
          if (Date.now() >= deadline) throw error;
          answer = { status: 0, body: {} };
        }
        if (answer.status === 403) {
          own.delete(attemptId);
          throw refusal(403, "authorization-denied", "The other server denied this request.");
        }
        if (answer.status === 410 || answer.status === 404) {
          own.delete(attemptId);
          throw refusal(410, "authorization-expired", "The approval expired. Start again.");
        }
        if (answer.status === 200 && answer.body.status === "issued") {
          const token = answer.body.token;
          if (typeof token !== "string" || !TOKEN.test(token)) {
            own.delete(attemptId);
            throw refusal(502, "address-unreachable", "That server did not finish signing in.");
          }
          own.delete(attemptId);
          const id = `adr_${randomBytes(12).toString("hex")}`;
          const stored: Stored = { id, origin: attempt.origin.origin, label: attempt.label, token, allowPrivate: attempt.allowPrivate };
          write(userId, [...read(userId), stored]);
          return connectionOf(stored);
        }
        if (Date.now() + attempt.intervalMs >= deadline) {
          if (Date.now() >= attempt.expiresAt) {
            own.delete(attemptId);
            throw refusal(410, "authorization-expired", "The approval expired. Start again.");
          }
          throw refusal(409, "authorization-pending", "Waiting for approval on the other server.");
        }
        await new Promise((resolve) => setTimeout(resolve, attempt.intervalMs));
      }
    },

    async cancel(userId, attemptId) {
      attempts.get(userId)?.delete(attemptId);
    },

    async rename(userId, connectionId, label) {
      const all = read(userId);
      const found = all.find((item) => item.id === connectionId);
      if (!found) throw refusal(404, "device-unknown", "unknown server");
      // Local label only: the other server is not told.
      found.label = cleanServerName(label) || found.label;
      write(userId, all);
      return connectionOf(found);
    },

    async forget(userId, connectionId) {
      const stored = find(userId, connectionId);
      try {
        await call(new URL(stored.origin), {
          method: "POST", path: "/api/auth/cli/logout", bearer: stored.token, allowPrivate: stored.allowPrivate, timeoutMs: 5_000,
        });
      } catch { /* best effort: the entry is removed either way */ }
      write(userId, read(userId).filter((item) => item.id !== connectionId));
    },

    /** People who hold connections of this kind, so their notices start at boot. */
    legacyUserIds() {
      let names: string[] = [];
      try { names = readdirSync(options.rootDir()); } catch { return []; }
      return names.flatMap((name) => {
        try {
          const file = record(JSON.parse(readFileSync(join(options.rootDir(), name, "address.json"), "utf8")));
          const userId = file.userId;
          return typeof userId === "string" && personDir(userId) === join(options.rootDir(), name)
            && Array.isArray(file.connections) && file.connections.length ? [userId] : [];
        } catch {
          return [];
        }
      });
    },

    async release() {},

    async removeAccount(userId) {
      attempts.delete(userId);
      await rm(personDir(userId), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    },

    async closeAll() {
      attempts.clear();
    },
  };
  return transport;
}
