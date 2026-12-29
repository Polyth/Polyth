// Access control: optional UI password gating /api + /ws. Sessions are
// remembered devices — an httpOnly cookie holds a random token whose SHA-256
// lives in data/auth.json, so a leaked file never yields a usable credential.
// Password hashing is crypto.scrypt (no novel crypto), login is rate-limited
// per client IP, and everything is OFF unless a password is set.
//
// Canonical API is ingress-aware `resolve()`. Loopback optional never applies
// to Polyth Link ingress, even when the tunnel physically connects via 127.0.0.1.
import { randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { loadAuthState, type StoredSession } from "./authState.ts";
import { dirname } from "node:path";
import { atomicWriteSync } from "@polyth/plugins";
import { canonicalSecurity } from "./runtimeSecurity.ts";
import { principalAllowsRemoteCapability } from "@polyth/contracts";
import type {
  AuthPrincipal,
  AuthResolution,
  AuthStatusDto,
  RequestIngress,
} from "@polyth/contracts";

// ---- password hashing (scrypt, self-describing storage format) -------------

/** `scrypt$<saltHex>$<hashHex>` — verifiable without extra metadata. */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const salt = Buffer.from(parts[1]!, "hex");
    const want = Buffer.from(parts[2]!, "hex");
    const got = scryptSync(password, salt, want.length);
    return want.length > 0 && timingSafeEqual(want, got);
  } catch {
    return false;
  }
}

// ---- login rate limiter (pure, clock-injected) ------------------------------

interface RateLimiterOptions {
  /** Failures inside the window before the key locks (default 10). */
  maxAttempts?: number;
  /** Sliding failure window in ms (default 10 minutes). */
  windowMs?: number;
  /** Lockout duration once tripped, in ms (default 15 minutes). */
  lockoutMs?: number;
  now?: () => number;
}

type RateCheck = { allowed: true } | { allowed: false; retryAfterSec: number };

interface LoginRateLimiter {
  check(key: string): RateCheck;
  fail(key: string): void;
  succeed(key: string): void;
}

export function createLoginRateLimiter(opts: RateLimiterOptions = {}): LoginRateLimiter {
  const max = opts.maxAttempts ?? 10;
  const windowMs = opts.windowMs ?? 10 * 60_000;
  const lockoutMs = opts.lockoutMs ?? 15 * 60_000;
  const now = opts.now ?? Date.now;
  const buckets = new Map<string, { failures: number[]; lockedUntil: number }>();

  return {
    check(key) {
      const b = buckets.get(key);
      if (!b) return { allowed: true };
      const t = now();
      if (b.lockedUntil > t) return { allowed: false, retryAfterSec: Math.ceil((b.lockedUntil - t) / 1000) };
      return { allowed: true };
    },
    fail(key) {
      const t = now();
      const b = buckets.get(key) ?? { failures: [], lockedUntil: 0 };
      b.failures = b.failures.filter((ts) => t - ts < windowMs);
      b.failures.push(t);
      if (b.failures.length >= max) {
        b.lockedUntil = t + lockoutMs;
        b.failures = [];
      }
      buckets.set(key, b);
    },
    succeed(key) {
      buckets.delete(key);
    },
  };
}

/** Unidentified clients (no socket address) share one budget instead of each
 *  getting a fresh window. */
export const rateKeyFor = (remoteAddr: string | undefined): string => remoteAddr || "anon";

// ---- auth service ------------------------------------------------------------

/** The subset of IncomingMessage the resolver reads — fully fakeable in tests. */
export interface AuthRequestLike {
  headers: {
    cookie?: string;
    "user-agent"?: string;
    /** `Bearer pth_…` command-line access token. */
    authorization?: string;
    /** Marks a command-line client asking for the owner-enabled no-token mode. */
    "x-polyth-cli"?: string;
    /** Browser provenance; any of these means "not a command-line client". */
    origin?: string;
    "sec-fetch-site"?: string;
    "sec-fetch-mode"?: string;
  };
  socket: { remoteAddress?: string };
  /** Set by `authRequestLike` when any forwarding header arrived: the peer
   *  may be an unconfigured reverse proxy relaying someone else. */
  forwarded?: boolean;
  /** Request method and raw path (no query, not decoded or normalized), set
   *  by `authRequestLike`. Only a companion token reads them: it
   *  authenticates nothing but `companionPathAllowed` paths. */
  method?: string;
  path?: string;
}

const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "via"] as const;

const singleHeader = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? (value.length === 1 ? value[0] : undefined) : value;

/** The resolver's view of a real request: only the headers it may read. */
export function authRequestLike(req: {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string } | null;
  method?: string;
  url?: string;
}): AuthRequestLike {
  const headers: AuthRequestLike["headers"] = {};
  for (const name of ["cookie", "user-agent", "authorization", "x-polyth-cli", "origin", "sec-fetch-site", "sec-fetch-mode"] as const) {
    const value = singleHeader(req.headers[name]);
    if (value !== undefined) headers[name] = value;
  }
  const forwarded = FORWARDING_HEADERS.some((name) => req.headers[name] !== undefined);
  const path = typeof req.url === "string" ? req.url.split("?", 1)[0]! : undefined;
  return {
    headers,
    socket: { remoteAddress: req.socket?.remoteAddress },
    ...(forwarded ? { forwarded: true } : {}),
    ...(typeof req.method === "string" ? { method: req.method } : {}),
    ...(path !== undefined ? { path } : {}),
  };
}

/** RFC 1918 IPv4, IPv6 unique-local and link-local. Deliberately excludes
 *  carrier-grade NAT (100.64/10): overlay networks commonly front a public
 *  reverse proxy from that range. */
export function isPrivateNetworkAddress(address: string | undefined): boolean {
  if (!address) return false;
  const value = address.trim().toLowerCase();
  const v4 = value.startsWith("::ffff:") ? value.slice(7) : value;
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (octets) {
    const [a, b] = [Number(octets[1]), Number(octets[2])];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return /^f[cd][0-9a-f]{2}:/.test(value) || /^fe[89ab][0-9a-f]:/.test(value);
}

/** A command-line client asking for the no-token mode: the explicit marker
 *  header, and none of the provenance headers every browser sends. */
export function isCommandLineRequest(request: AuthRequestLike): boolean {
  const { headers } = request;
  return headers["x-polyth-cli"] === "1"
    && headers.origin === undefined
    && headers["sec-fetch-site"] === undefined
    && headers["sec-fetch-mode"] === undefined
    && request.forwarded !== true;
}

/** `Authorization: Bearer <token>` value, or null. */
export function bearerToken(request: AuthRequestLike): string | null {
  const raw = request.headers.authorization;
  if (typeof raw !== "string" || raw.length > 256) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match ? match[1]! : null;
}

export interface AuthDeviceDto {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  label: string;
  current: boolean;
}

export type GateDenial = { status: number; body: { error: string; message: string } };

type LoginResult =
  | { ok: true; token: string }
  | { ok: false; status: number; error: string; message: string; retryAfterSec?: number };

export type PairedDeviceResolver = (
  ingress: Extract<RequestIngress, { kind: "polyth-link" }>,
) => AuthPrincipal | null;

/** The tunnel's companion tokens: `resolve` maps a presented `pwc_` token to
 *  its live principal, `refresh` re-reads one by token id. Both answer null
 *  once the issuing device is revoked, forgotten or its account is gone. */
export interface CompanionTokenResolver {
  resolve(token: string): AuthPrincipal | null;
  refresh(tokenId: string): AuthPrincipal | null;
  /** Trades the one-time code a person typed on their watch for that watch's
   *  own token; null for a code that is wrong, used or too old. */
  claim?(input: { code: string; label: string }): { userId: string; token: string } | null;
  /** A watch connected with a code gives that token up. */
  release?(token: string): void;
}

interface AuthServiceOptions {
  /** Persistence file (data/auth.json): password hashes + remembered sessions. */
  file: string;
  /** Stable bootstrap owner used to adopt legacy password/session state. */
  ownerUserId?: string;
  /** Plaintext password from POLYTH_UI_PASSWORD — owner-only, hashed at boot, never stored. */
  envPassword?: string | undefined;
  /** POLYTH_UI_PASSWORD_LOCALHOST=optional — public-http loopback skips auth. */
  localhostOptional?: boolean;
  now?: () => number;
  limiter?: LoginRateLimiter;
  /** Session idle expiry in ms (default 30 days). */
  sessionTtlMs?: number;
  /** Cookie name. Include the listen port so instances on one host do not collide. */
  cookieName?: string;
  /** Look up the live paired-device principal. Never reads client headers. */
  resolvePairedDevice?: PairedDeviceResolver;
}

export class AuthorizationError extends Error {
  readonly code: "unauthorized" | "forbidden";
  readonly status: number;
  constructor(code: "unauthorized" | "forbidden", message: string) {
    super(message);
    this.name = "AuthorizationError";
    this.code = code;
    this.status = code === "unauthorized" ? 401 : 403;
  }
}

export interface AuthService {
  enabled(): boolean;
  cookieName(): string;
  resolve(request: AuthRequestLike, ingress: RequestIngress): AuthResolution;
  requireCapability(principal: AuthPrincipal, capability: string): void;
  /** Server-owned user identity carried by a resolved principal. */
  userIdForPrincipal(principal: AuthPrincipal): string | undefined;
  /** Accounts with usable credentials on this server. */
  accountIds(): string[];
  hasCredential(userId: string): boolean;
  setPassword(userId: string, password: string): void;
  /** Removes credentials and remembered sessions, but never tenant data. */
  removeAccount(userId: string): boolean;
  /** null = request may proceed; otherwise the 401 to answer with. */
  gate(request: AuthRequestLike, ingress: RequestIngress): GateDenial | null;
  login(password: string, remoteAddr: string | undefined, userAgent?: string, userId?: string): LoginResult;
  logout(token: string | null): void;
  logoutAll(userId?: string): void;
  listSessions(currentToken: string | null, userId?: string): AuthDeviceDto[];
  revoke(id: string, userId?: string): boolean;
  tokenOf(req: AuthRequestLike): string | null;
  attachPairedDeviceResolver(resolver: PairedDeviceResolver): void;
  attachCompanionResolver(resolver: CompanionTokenResolver): void;
  /** The token a watch gets for its one-time code, or null. */
  claimCompanion(input: { code: string; label: string }): string | null;
  /** Ends a token `claimCompanion` handed out; its holder asks. */
  releaseCompanion(token: string): void;
  /** The principal as it stands now (revoked token, ended session, lost
   *  pairing: null). Long-lived channels call it before each delivery. */
  refreshPrincipal(principal: AuthPrincipal): AuthPrincipal | null;
  statusDto(resolution: AuthResolution): AuthStatusDto;
}

const AUTH_COOKIE = "polyth_auth";

export const UNTRUSTED_INGRESS_HEADERS = [
  "authorization",
  "cookie",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "x-polyth-internal-token",
  "x-polyth-link-token",
  "x-polyth-link-connection",
  "x-polyth-link-device",
] as const;

type IdentifiedPrincipal = AuthPrincipal & { userId?: string };

export const isLoopbackAddress = (addr: string | undefined): boolean =>
  !!addr && (addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1");

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

export function parseCookieToken(cookieHeader: string | undefined, cookieName = AUTH_COOKIE): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === cookieName) {
      const v = part.slice(eq + 1).trim();
      return /^[0-9a-f]{64}$/.test(v) ? v : null;
    }
  }
  return null;
}

function strictCookieToken(cookieHeader: string | undefined, cookieName: string): string | null {
  if (!cookieHeader || cookieHeader.length > 16_384) return null;
  const values: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1 || part.slice(0, eq).trim() !== cookieName) continue;
    values.push(part.slice(eq + 1).trim());
  }
  return values.length === 1 && /^[0-9a-f]{64}$/.test(values[0]!) ? values[0]! : null;
}

export function publicHttpIngress(
  req: AuthRequestLike,
  opts: { listenerId?: string; secure?: boolean; proxied?: boolean } = {},
): RequestIngress {
  return {
    kind: "public-http",
    listenerId: opts.listenerId ?? "public",
    // A request relayed by a trusted proxy is never local, whatever the peer
    // address looks like: loopback grants local-user trust in `auth.resolve`.
    loopback: opts.proxied !== true && isLoopbackAddress(req.socket.remoteAddress),
    secure: opts.secure === true,
    ...(opts.proxied === true ? { proxied: true } : {}),
  };
}

function principalHasCapability(principal: AuthPrincipal, capability: string): boolean {
  if (!capability) return false;
  switch (principal.kind) {
    case "anonymous":
      return false;
    case "local-user":
    case "internal-service":
      return true;
    case "ui-session":
    case "paired-device":
    case "access-token":
      // A guarded account's ceiling applies to every ingress of that account.
      return principalAllowsRemoteCapability(principal, capability);
  }
}

export function requirePrincipalCapability(principal: AuthPrincipal, capability: string): void {
  if (principal.kind === "anonymous") {
    throw new AuthorizationError("unauthorized", "authentication required");
  }
  if (!principalHasCapability(principal, capability)) {
    console.warn(`[polyth] authorization denied capability=${capability} principal=${principal.kind}`);
    throw new AuthorizationError("forbidden", "not allowed");
  }
}

export function authCookieHeader(opts: {
  name: string;
  token: string;
  maxAgeSec: number;
  secure: boolean;
}): string {
  const secure = opts.secure ? "; Secure" : "";
  return `${opts.name}=${opts.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${opts.maxAgeSec}${secure}`;
}

export function clearAuthCookieHeader(opts: { name: string; secure: boolean }): string {
  const secure = opts.secure ? "; Secure" : "";
  return `${opts.name}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;
}

const ANONYMOUS: AuthPrincipal = { kind: "anonymous" };

function canonicalOnly(): never {
  throw Object.assign(new Error("Canonical identity HTTP/API is the active authority"), { code: "unavailable" });
}

function boundCanonicalAuthService(): AuthService | null {
  const security = canonicalSecurity();
  if (!security) return null;
  const gateway = security.auth;
  const tokenOf = (req: AuthRequestLike): string | null => strictCookieToken(req.headers.cookie, gateway.cookieName());
  return {
    enabled: () => true,
    cookieName: () => gateway.cookieName(),
    resolve: (request, ingress) => gateway.resolve(request, ingress),
    gate: (request, ingress) => gateway.gate(request, ingress),
    requireCapability: (principal, capability) => requirePrincipalCapability(principal, capability),
    userIdForPrincipal: (principal) => gateway.userIdForPrincipal(principal),
    accountIds: () => security.control.all<{ id: string }>(
      "SELECT u.id FROM users u JOIN principals p ON p.id=u.id WHERE p.kind='user' AND p.status='active' ORDER BY u.id",
    ).map((row) => row.id),
    // In canonical mode account existence, not a legacy password row, is the
    // durable delivery/pairing existence check. Accounts may authenticate via
    // passkey or an external identity without a local password credential.
    hasCredential: (userId) => gateway.accountExists(userId),
    setPassword: () => canonicalOnly(),
    removeAccount: () => canonicalOnly(),
    login: () => canonicalOnly(),
    logout(token) { security.identity.sessions.logout(token); },
    logoutAll: () => canonicalOnly(),
    listSessions: () => canonicalOnly(),
    revoke: () => canonicalOnly(),
    tokenOf,
    attachPairedDeviceResolver: (resolver) => gateway.attachPairedDeviceResolver(resolver),
    attachCompanionResolver: (resolver) => gateway.attachCompanionResolver(resolver),
    claimCompanion: (input) => gateway.claimCompanion(input),
    releaseCompanion: (token) => gateway.releaseCompanion(token),
    refreshPrincipal: (principal) => gateway.refreshPrincipal(principal),
    statusDto(resolution) {
      return {
        required: resolution.principal.kind !== "paired-device",
        authorized: resolution.authenticated,
        scope: resolution.principal.kind,
      };
    },
  };
}

export function createAuthService(opts: AuthServiceOptions): AuthService {
  const canonical = boundCanonicalAuthService();
  if (canonical) return canonical;

  const now = opts.now ?? Date.now;
  const ttl = opts.sessionTtlMs ?? 30 * 24 * 60 * 60_000;
  const limiter = opts.limiter ?? createLoginRateLimiter({ now });
  const cookieName = opts.cookieName ?? AUTH_COOKIE;
  const ownerUserId = opts.ownerUserId ?? "usr_owner";
  const localUser = { kind: "local-user", trustedLoopback: true, userId: ownerUserId } as AuthPrincipal;
  let pairedResolver: PairedDeviceResolver | undefined = opts.resolvePairedDevice;

  const { stored, adoptedLegacySessions } = loadAuthState(opts.file, ownerUserId);

  // Env password wins for the bootstrap owner but is never written to disk:
  // removing the variable returns to the stored owner hash/credential.
  const envHash = opts.envPassword ? hashPassword(opts.envPassword) : null;
  const credentialHash = (userId: string): string | null => {
    if (userId === ownerUserId && envHash) return envHash;
    const account = stored.credentials.find((credential) => credential.userId === userId);
    if (account) return account.passwordHash;
    return userId === ownerUserId ? stored.passwordHash : null;
  };

  const purge = (): void => {
    const t = now();
    stored.sessions = stored.sessions.filter((session) => t - session.lastSeenAt < ttl);
  };

  const save = (): void => {
    purge();
    mkdirSync(dirname(opts.file), { recursive: true });
    atomicWriteSync(opts.file, `${JSON.stringify(stored, null, 2)}\n`, 0o600);
  };
  purge();
  if (adoptedLegacySessions) save();

  const sessionFor = (token: string | null): StoredSession | null => {
    if (!token) return null;
    const hash = sha256(token);
    const session = stored.sessions.find((candidate) => candidate.tokenHash === hash);
    if (!session) return null;
    if (now() - session.lastSeenAt >= ttl) return null;
    return session;
  };

  const sessionById = (id: string): StoredSession | undefined =>
    stored.sessions.find((session) => session.id === id);

  // lastSeen writes are throttled: an active tab polls constantly and must not
  // turn every request into a disk write.
  const touch = (session: StoredSession): void => {
    const t = now();
    if (t - session.lastSeenAt < 60_000) return;
    session.lastSeenAt = t;
    save();
  };

  const resolvePublicHttp = (req: AuthRequestLike, ingress: Extract<RequestIngress, { kind: "public-http" }>): AuthResolution => {
    const token = parseCookieToken(req.headers.cookie, cookieName);
    const session = sessionFor(token);
    if (session) {
      touch(session);
      const principal = {
        kind: "ui-session",
        sessionId: session.id,
        rememberedDeviceId: session.id,
        userId: session.userId,
      } as AuthPrincipal;
      return { principal, authenticated: true };
    }
    if (!svc.enabled()) {
      if (ingress.loopback) return { principal: localUser, authenticated: true };
      return { principal: ANONYMOUS, authenticated: false };
    }
    if (opts.localhostOptional && ingress.loopback) {
      return { principal: localUser, authenticated: true };
    }
    return { principal: ANONYMOUS, authenticated: false };
  };

  const svc: AuthService = {
    enabled: () => Boolean(envHash || stored.passwordHash || stored.credentials.length > 0),
    cookieName: () => cookieName,

    attachPairedDeviceResolver(resolver) {
      pairedResolver = resolver;
    },

    // The legacy authority has no bearer tokens; a companion token presented
    // to it stays anonymous, and none is handed out.
    attachCompanionResolver() {},
    claimCompanion: () => null,
    releaseCompanion() {},

    // The legacy authority issues no tokens; its principals keep their
    // existing socket behaviour.
    refreshPrincipal: (principal) => principal.kind === "access-token" ? null : principal,

    resolve(request, ingress) {
      if (ingress.kind === "polyth-link") {
        const paired = pairedResolver?.(ingress) ?? null;
        if (paired && paired.kind === "paired-device" && paired.connectionId === ingress.connectionId) {
          const userId = (paired as IdentifiedPrincipal).userId;
          // Secondary account credentials are the durable existence check for
          // that account. Removing the account invalidates all of its paired
          // channels immediately; legacy/owner pairings retain compatibility.
          if (userId && userId !== ownerUserId && !credentialHash(userId)) {
            return { principal: ANONYMOUS, authenticated: false };
          }
          return { principal: paired, authenticated: true };
        }
        return { principal: ANONYMOUS, authenticated: false };
      }
      if (ingress.kind === "internal") {
        return {
          principal: { kind: "internal-service", serviceId: ingress.serviceId },
          authenticated: true,
        };
      }
      return resolvePublicHttp(request, ingress);
    },

    requireCapability(principal, capability) {
      requirePrincipalCapability(principal, capability);
    },

    userIdForPrincipal(principal) {
      const direct = (principal as IdentifiedPrincipal).userId;
      if (typeof direct === "string" && direct) return direct;
      if (principal.kind === "local-user") return ownerUserId;
      if (principal.kind === "ui-session") return sessionById(principal.sessionId)?.userId ?? ownerUserId;
      // Pairing rows created before account ownership existed belonged to the
      // only account Polyth had. New pairings carry userId from the tunnel store.
      if (principal.kind === "paired-device") return ownerUserId;
      return undefined;
    },

    accountIds() {
      const ids = new Set(stored.credentials.map((credential) => credential.userId));
      if (credentialHash(ownerUserId)) ids.add(ownerUserId);
      return [...ids];
    },

    hasCredential: (userId) => credentialHash(userId) !== null,

    setPassword(userId, password) {
      if (!userId) throw Object.assign(new Error("user id is required"), { code: "invalid-input" });
      if (!password || password.length > 1024) {
        throw Object.assign(new Error("password must be 1-1024 characters"), { code: "invalid-input" });
      }
      const passwordHash = hashPassword(password);
      const existing = stored.credentials.find((credential) => credential.userId === userId);
      if (existing) existing.passwordHash = passwordHash;
      else stored.credentials.push({ userId, passwordHash });
      // A managed owner credential supersedes the legacy stored hash. The env
      // password, when present, intentionally continues to override both.
      if (userId === ownerUserId) stored.passwordHash = null;
      save();
    },

    removeAccount(userId) {
      const credentialsBefore = stored.credentials.length;
      const sessionsBefore = stored.sessions.length;
      stored.credentials = stored.credentials.filter((credential) => credential.userId !== userId);
      stored.sessions = stored.sessions.filter((session) => session.userId !== userId);
      if (userId === ownerUserId && !envHash) stored.passwordHash = null;
      const changed = credentialsBefore !== stored.credentials.length
        || sessionsBefore !== stored.sessions.length;
      if (changed) save();
      return changed;
    },

    gate(request, ingress) {
      const resolution = svc.resolve(request, ingress);
      if (resolution.authenticated) return null;
      return { status: 401, body: { error: "unauthorized", message: "authentication required" } };
    },

    statusDto(resolution) {
      return {
        required: resolution.principal.kind === "paired-device" ? false : svc.enabled(),
        authorized: resolution.authenticated,
        scope: resolution.principal.kind,
      };
    },

    tokenOf: (req) => parseCookieToken(req.headers.cookie, cookieName),

    login(password, remoteAddr, userAgent, userId = ownerUserId) {
      const hash = credentialHash(userId);
      if (!hash) {
        return {
          ok: false,
          status: svc.enabled() ? 401 : 400,
          error: svc.enabled() ? "invalid-password" : "auth-disabled",
          message: svc.enabled() ? "wrong account or password" : "no UI password is configured",
        };
      }
      const key = rateKeyFor(remoteAddr);
      const rate = limiter.check(key);
      if (!rate.allowed) {
        return {
          ok: false, status: 429, error: "rate-limited",
          message: `too many attempts — try again in ${rate.retryAfterSec}s`,
          retryAfterSec: rate.retryAfterSec,
        };
      }
      if (!verifyPassword(password, hash)) {
        limiter.fail(key);
        return { ok: false, status: 401, error: "invalid-password", message: "wrong account or password" };
      }
      limiter.succeed(key);
      const token = randomBytes(32).toString("hex");
      const t = now();
      stored.sessions.push({
        id: sha256(token).slice(0, 12),
        userId,
        tokenHash: sha256(token),
        createdAt: t,
        lastSeenAt: t,
        // Same bound as the identity store's label: long enough to keep the
        // shell token a phone or desktop app appends to its user agent.
        label: (userAgent ?? "").slice(0, 200),
      });
      save();
      return { ok: true, token };
    },

    logout(token) {
      if (!token) return;
      const hash = sha256(token);
      const before = stored.sessions.length;
      stored.sessions = stored.sessions.filter((session) => session.tokenHash !== hash);
      if (stored.sessions.length !== before) save();
    },

    logoutAll(userId) {
      if (stored.sessions.length === 0) return;
      const before = stored.sessions.length;
      stored.sessions = userId
        ? stored.sessions.filter((session) => session.userId !== userId)
        : [];
      if (stored.sessions.length !== before) save();
    },

    listSessions(currentToken, userId) {
      purge();
      const currentHash = currentToken ? sha256(currentToken) : null;
      const current = sessionFor(currentToken);
      const targetUserId = userId ?? current?.userId;
      return stored.sessions
        .filter((session) => !targetUserId || session.userId === targetUserId)
        .map((session) => ({
          id: session.id,
          createdAt: session.createdAt,
          lastSeenAt: session.lastSeenAt,
          label: session.label,
          current: session.tokenHash === currentHash,
        }))
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    },

    revoke(id, userId) {
      const before = stored.sessions.length;
      stored.sessions = stored.sessions.filter((session) =>
        session.id !== id || (userId !== undefined && session.userId !== userId));
      if (stored.sessions.length !== before) {
        save();
        return true;
      }
      return false;
    },
  };
  return svc;
}
