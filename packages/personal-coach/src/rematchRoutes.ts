/**
 * REMATCH coach sync over HTTP, two halves.
 *
 * `/hooks/coach/rematch/v1/*` is for the phone: outside `/api`, so the host
 * hands it over without a tenant. The bearer token is the only authority; this
 * half never reads `rc.space`, and answers its own errors, because outside
 * `/api` the host shows the app shell in place of a refusal.
 * `/api/personal-coach/rematch*` is for the person: connect, list, disconnect.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { RouteHandler, RouteRequest, SpaceContext } from "@polyth/contracts";
import { coachProjectIdOf } from "./projectScope.ts";
import { REMATCH_TOKEN, rematchHash, type RematchDevice } from "./rematch.ts";
import { isRow, parseRematchSync, REMATCH_LIMITS } from "./rematchWire.ts";
import type { PersonalCoachService } from "./service.ts";

export const REMATCH_HOOK = "/hooks/coach/rematch/v1";
const OWNER = "/api/personal-coach/rematch";
const CODE_MS = 10 * 60_000;
const PAIR_BODY_BYTES = 4 * 1024;
const SYNC_PER_MINUTE = 30;
const WRONG_CODES_PER_MINUTE = 10;

interface Place { userId: string; spaceId: string; projectId: string }

export interface RematchRouteDeps {
  coach: PersonalCoachService;
  personOf(userId: string, spaceId: string): SpaceContext | undefined;
  /** Every Coach project of this server, with its one owner. */
  projects(): Array<{ id: string; spaceId: string; ownerUserId?: string }>;
  /** The server's declared public HTTPS origin, or null. */
  publicOrigin(): string | null;
  now(): number;
}

const codeOf = (cause: unknown): unknown => (cause as { code?: unknown } | null)?.code;

/** The body, or `undefined` past the limit. The rest is let through unread, so the answer still reaches the phone. */
function readLimited(req: IncomingMessage, limit: number): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"] ?? 0) > limit) { req.resume(); resolve(undefined); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { chunks.length = 0; resolve(undefined); } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("aborted")));
  });
}

/** Allows `max` hits per key and minute. */
function perMinute(max: number, now: () => number) {
  let minute = -1;
  const hits = new Map<string, number>();
  return (key: string): boolean => {
    const current = Math.floor(now() / 60_000);
    if (current !== minute) { minute = current; hits.clear(); }
    hits.set(key, (hits.get(key) ?? 0) + 1);
    return hits.get(key)! <= max;
  };
}

const deviceView = ({ id, name, platform, appVersion, createdAt, lastSeenAt }: RematchDevice) => ({ id, name, platform, appVersion, createdAt, lastSeenAt });

export function personalCoachRematchRoutes(deps: RematchRouteDeps): RouteHandler {
  const codes = new Map<string, Place & { expiresAt: number }>();
  const syncAllowed = perMinute(SYNC_PER_MINUTE, deps.now);
  const wrongAllowed = perMinute(WRONG_CODES_PER_MINUTE, deps.now);

  // Token hash → where its project is. Only a signpost: the project's own file decides on every request.
  const places = new Map<string, Place>();
  let loading: Promise<boolean> | undefined;
  const open = async ({ userId, spaceId, projectId }: Place) => {
    const person = deps.personOf(userId, spaceId);
    if (!person) throw Object.assign(new Error("not found"), { code: "not-found" });
    return deps.coach.rematchForProject(person, projectId);
  };
  /** Reads every project's phones once. False when one could not be read: then an unknown token may still be a good one. */
  const load = (): Promise<boolean> => loading ??= (async () => {
    let complete = true;
    for (const { id, spaceId, ownerUserId } of deps.projects()) {
      if (!ownerUserId) continue;
      const place = { userId: ownerUserId, spaceId, projectId: id };
      try {
        for (const { tokenHash } of (await open(place)).read().devices) places.set(tokenHash, place);
      } catch (cause) {
        if (codeOf(cause) !== "not-found") complete = false;
      }
    }
    if (!complete) loading = undefined;
    return complete;
  })();

  const hook = async (rc: RouteRequest): Promise<void> => {
    const { method, req, res, json } = rc;
    const path = rc.path.slice(REMATCH_HOOK.length);
    const refuse = (status: number, error: string, message?: string): void => {
      if (status === 429) res.setHeader("retry-after", "60");
      json(status, { error, ...(message ? { message } : {}) });
    };
    const body = async (limit: number): Promise<unknown> => {
      const raw = await readLimited(req, limit);
      if (raw === undefined) { res.setHeader("connection", "close"); refuse(413, "too-large", `At most ${limit / 1024} KB`); return undefined; }
      try { return JSON.parse(raw) ?? null; } catch { refuse(400, "invalid-input", "the body must be JSON"); return undefined; }
    };

    if (path === "/pair") {
      if (method !== "POST") return refuse(405, "method-not-allowed");
      const input = await body(PAIR_BODY_BYTES);
      if (input === undefined) return;
      const hash = rematchHash(isRow(input) && typeof input.code === "string" ? input.code : "");
      const place = codes.get(hash);
      codes.delete(hash);
      // Only wrong codes count, so nobody can keep the owner from connecting by guessing.
      if (!place || place.expiresAt <= deps.now()) return wrongAllowed("pair") ? refuse(404, "not-found") : refuse(429, "too-many-requests");
      const device = isRow(input) && isRow(input.device) ? input.device : {};
      const label = (value: unknown, fallback: string): string =>
        (typeof value === "string" && value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 40)) || fallback;
      const issued = (await open(place)).pair({ name: label(device.name, "Phone"), platform: label(device.platform, "?"), appVersion: label(device.appVersion, "?") });
      places.set(rematchHash(issued.token), { userId: place.userId, spaceId: place.spaceId, projectId: place.projectId });
      res.setHeader("cache-control", "no-store");
      return json(200, issued);
    }

    if (path !== "/sync" && path !== "/device") return refuse(404, "not-found");
    if (method !== (path === "/sync" ? "POST" : "DELETE")) return refuse(405, "method-not-allowed");
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
    const hash = rematchHash(token);
    // A 401 makes the app forget its token, so it is said only when it is certain.
    if (REMATCH_TOKEN.test(token) && !places.has(hash) && !(await load()) && !places.has(hash)) return refuse(503, "unavailable");
    const place = REMATCH_TOKEN.test(token) ? places.get(hash) : undefined;
    const unknown = (): void => { places.delete(hash); refuse(401, "unauthorized"); };
    if (!place) return unknown();
    if (!syncAllowed(hash)) return refuse(429, "too-many-requests");
    let store;
    try { store = await open(place); } catch (cause) {
      if (codeOf(cause) === "not-found") return unknown();
      throw cause;
    }
    const device = store.deviceOf(hash);
    if (!device) return unknown();
    if (path === "/device") {
      store.revoke(device.id);
      places.delete(hash);
      res.writeHead(204).end();
      return;
    }
    const input = await body(REMATCH_LIMITS.bodyBytes);
    if (input === undefined) return;
    let sync;
    try { sync = parseRematchSync(input); } catch (cause) { return refuse(400, "invalid-input", (cause as Error).message); }
    const reply = store.sync(hash, sync);
    if (!reply) return unknown();
    res.setHeader("cache-control", "no-store");
    json(200, reply);
  };

  return async (rc) => {
    if (rc.path === REMATCH_HOOK || rc.path.startsWith(`${REMATCH_HOOK}/`)) {
      try { await hook(rc); } catch (cause) {
        // The code alone: a message may carry a path or what the phone sent.
        console.warn(`[personal-coach] REMATCH sync failed (${String(codeOf(cause) ?? "error")})`);
        if (!rc.res.headersSent) rc.json(503, { error: "unavailable" });
      }
      return true;
    }
    if (rc.path !== OWNER && !rc.path.startsWith(`${OWNER}/`)) return false;
    const projectId = await coachProjectIdOf(rc, deps.coach);
    const store = await deps.coach.rematchForProject(rc.space, projectId);
    if (rc.path === OWNER && rc.method === "GET") {
      const { devices, snapshot } = store.read();
      rc.json(200, { devices: devices.map(deviceView), ...(snapshot ? { lastSyncAt: snapshot.receivedAt, health: !!snapshot.stats.health } : {}) });
      return true;
    }
    if (rc.path === `${OWNER}/code` && rc.method === "POST") {
      const origin = deps.publicOrigin();
      if (!origin?.startsWith("https://")) {
        throw Object.assign(new Error("The phone needs a public https address of this Polyth, and none is set."), { code: "unavailable" });
      }
      const now = deps.now();
      // One open code per project; a new one ends the last.
      for (const [key, one] of codes) if (one.expiresAt <= now || (one.projectId === projectId && one.userId === rc.space.userId)) codes.delete(key);
      const code = randomBytes(16).toString("base64url");
      codes.set(rematchHash(code), { userId: rc.space.userId, spaceId: rc.space.spaceId, projectId, expiresAt: now + CODE_MS });
      rc.res.setHeader("cache-control", "no-store");
      rc.json(200, { link: `rematch://coach?v=1&u=${encodeURIComponent(origin.replace(/\/+$/, ""))}&c=${code}`, expiresAt: now + CODE_MS });
      return true;
    }
    if (rc.path.startsWith(`${OWNER}/devices/`) && rc.method === "DELETE") {
      if (!store.revoke(rc.path.slice(`${OWNER}/devices/`.length))) throw Object.assign(new Error("That phone is not connected"), { code: "not-found" });
      rc.json(200, { devices: store.read().devices.map(deviceView) });
      return true;
    }
    return false;
  };
}
