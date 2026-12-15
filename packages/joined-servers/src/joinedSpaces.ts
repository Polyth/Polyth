// Spaces a person here joined on OTHER Polyth servers. A transport (Polyth
// Link today) owns each connection's identity or credential and opens it; this
// core owns everything else: the cached Spaces, the person's labels, the Space
// gate, forwarding and notices. Every lookup is keyed by the account id, so
// nobody sees another person's servers or Spaces.
//
//   <rootDir>/<sha256(userId) 32>/account.json   our cached view, per connection its transport kind
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isSpaceColor, isSpaceIcon, type Disposable, type SpaceRole } from "@polyth/contracts";
import type {
  JoinedEndpoint,
  JoinedJoinAttempt,
  JoinedJoinContext,
  JoinedSpace,
  JoinedSpacesService,
  JoinedTransport,
  JoinedTransports,
  ServerPersonNotices,
} from "@polyth/plugins";
import {
  createSpaceGate,
  endpointTarget,
  forwardedRequestHeaders,
  proxyJson,
  readBody,
  refuseUpgrade,
  relayHttp,
  relayUpgrade,
  sendError,
} from "./joinedForward.ts";
import { cleanServerName } from "./serverName.ts";
import { createNoticeRelay, type NoticeRelay } from "./joinedNotices.ts";

/** The request body cap, the same as this server's own. */
export const FORWARD_BODY_LIMIT = 25 * 1024 * 1024;
const UPDATE_NEEDED = "The other Polyth server needs an update to open this Space here.";
const OFFLINE = "The other Polyth server is not reachable right now.";
const UNKNOWN_SPACE = "unknown space";
const ATTEMPT_TTL_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const MAX_SPACES = 200;
/** The most base64 text one server's list may bring as Space icon images
 *  (about eight icons of the largest size a Space may have). */
const REMOTE_IMAGE_BUDGET = 8 * 90_000;
const METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);
const MUTATIONS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ROLES = new Set<string>(["viewer", "member", "admin", "owner"]);
const REMOTE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CONNECTION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const TRANSPORT_KIND = /^[a-z][a-z0-9-]{0,31}$/;
/** Requests that change which Space the other server remembers for us. */
const SELECTS_SPACE = /^\/api\/spaces(?:\/([^/]+)\/activate)?\/?$/;

interface JoinedTiming {
  statusMs: number;
  refreshMs: number;
  retryMinMs: number;
  retryMaxMs: number;
  requestMs: number;
  /** Wait for the answer while other forwards are held back behind it. */
  heldMs: number;
  /** How often each Space's notification list is read again. */
  noticeMs: number;
}

const TIMING: JoinedTiming = {
  statusMs: 15_000,
  refreshMs: 5 * 60_000,
  retryMinMs: 1_000,
  retryMaxMs: 60_000,
  requestMs: 20_000,
  heldMs: 60_000,
  noticeMs: 60_000,
};

export interface JoinedServer {
  connectionId: string;
  label: string;
  fingerprint: string;
  online: boolean;
}

interface RemoteSpace {
  id: string;
  name: string;
  color?: string;
  icon?: string;
  role: SpaceRole;
  memberCount: number;
}

interface Connection {
  connectionId: string;
  /** The `kind` of the transport that owns this connection. */
  transport: string;
  label: string;
  spaces: RemoteSpace[];
  /** This person's own names for some of the Spaces, by the other server's Space id. Never sent anywhere. */
  labels: Record<string, string>;
  session: JoinedEndpoint | null;
  online: boolean;
  revoked: boolean;
  /** Whether the other server honours `x-polyth-space`; absent until probed. */
  spaceHeader?: boolean;
  /** The Space the other server remembers for us; absent while uncertain. */
  activeSpaceId?: string;
  /** This person's account id there (`SpacesStateDto.user.id`). */
  remoteUserId?: string;
  gate: ReturnType<typeof createSpaceGate>;
  /** Ways to cut the exchanges running over this connection. */
  live: Set<() => void>;
  notices: NoticeRelay;
  timer?: ReturnType<typeof setTimeout>;
  ticking: Promise<void> | null;
  failures: number;
  refreshedAt: number;
  dropped: boolean;
}

interface Person {
  userId: string;
  connections: Map<string, Connection>;
  /** Joins in progress of this person: id → expiry and the transport running it. */
  attempts: Map<string, { expiry: number; transport: string }>;
  confirming: Set<string>;
  started: boolean;
  /** A join may have been saved by its transport but not yet by us. */
  unsynced: boolean;
  removed: boolean;
}

export class JoinedError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export const joinedSpaceId = (userId: string, connectionId: string, remoteSpaceId: string): string =>
  `rmt_${sha256(`${userId}\0${connectionId}\0${remoteSpaceId}`).slice(0, 24)}`;

const fingerprint = (connectionId: string): string => `${connectionId.slice(0, 4)}…${connectionId.slice(-4)}`;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? value as Record<string, unknown> : {};

const text = (value: unknown, limit = 200): string => typeof value === "string" ? value.slice(0, limit) : "";

/** An empty label map. The keys are the other server's Space ids, which are
 *  its data: without a prototype an id such as "__proto__" is an ordinary key
 *  and can never read as a label nobody set. */
const noLabels = (): Record<string, string> => Object.create(null) as Record<string, string>;

/** The person's own names: only for Spaces still shared, each cleaned like a server name. */
function savedLabels(value: unknown, spaces: readonly RemoteSpace[]): Record<string, string> {
  const out = noLabels();
  if (!value || typeof value !== "object") return out;
  const saved = value as Record<string, unknown>;
  for (const space of spaces) {
    const label = Object.hasOwn(saved, space.id) ? cleanServerName(saved[space.id]) : "";
    if (label) out[space.id] = label;
  }
  return out;
}

/** What every switcher calls a joined Space: the person's own label; else the
 *  server's label when it shares exactly one Space; else the other server's name. */
function shownName(conn: Pick<Connection, "label" | "spaces" | "labels">, space: RemoteSpace): string {
  return conn.labels[space.id] || (conn.spaces.length === 1 && conn.label ? conn.label : space.name);
}

/** The other server's Space list is its data: keep only well-formed entries. */
/** An icon that is an image (`data:` URL) rather than a glyph or a bundled path. */
const isImageIcon = (icon: string | undefined): boolean => !!icon && icon.startsWith("data:");

/** A Space as the account file keeps it: without its image. The file is read
 *  on every start and an image is back with the next list from that server. */
const savedSpace = (space: RemoteSpace): RemoteSpace => {
  if (!isImageIcon(space.icon)) return space;
  const { icon: _image, ...rest } = space;
  return rest;
};

function remoteSpaces(value: unknown): RemoteSpace[] {
  if (!Array.isArray(value)) return [];
  let imageBudget = REMOTE_IMAGE_BUDGET;
  return value.slice(0, MAX_SPACES).flatMap((entry): RemoteSpace[] => {
    const space = record(entry);
    if (typeof space.id !== "string" || !REMOTE_ID.test(space.id) || !ROLES.has(String(space.role))) return [];
    // Both are the other server's data: kept only when they pass the rule this
    // server applies to its own Spaces; otherwise the field goes, not the Space.
    // Images share one budget for the whole list, so a server that sends many
    // cannot fill this one's memory: past it a Space shows its monogram.
    const color = isSpaceColor(space.color) ? space.color : "";
    let icon = isSpaceIcon(space.icon) ? space.icon : "";
    if (isImageIcon(icon)) {
      if (icon.length > imageBudget) icon = "";
      else imageBudget -= icon.length;
    }
    return [{
      id: space.id,
      name: text(space.name) || space.id,
      ...(color ? { color } : {}),
      ...(icon ? { icon } : {}),
      role: space.role as SpaceRole,
      memberCount: Number.isSafeInteger(space.memberCount) ? space.memberCount as number : 1,
    }];
  });
}

export function createJoinedSpaces(options: {
  /** The directory holding every person's data; outside every Space. */
  rootDir: () => string;
  /** What the other server calls this device. */
  deviceLabel: () => string;
  timing?: Partial<JoinedTiming>;
  /** Where a person's notifications from joined Spaces go; resolved late. */
  notices?: () => Pick<ServerPersonNotices, "deliver" | "withdraw"> | undefined;
}) {
  const timing = { ...TIMING, ...options.timing };
  const people = new Map<string, Person>();
  const removing = new Set<string>();
  const transports = new Map<string, JoinedTransport>();
  /** People with no account file and no legacy state, so far: not read again
   *  until a transport arrives or the person joins something. */
  const absent = new Set<string>();
  let enabled = false;

  const personDir = (userId: string): string => join(options.rootDir(), sha256(userId).slice(0, 32));

  const newConnection = (person: Person, connectionId: string, transport: string, label: string, spaces: RemoteSpace[] = [], saved?: unknown): Connection => ({
    connectionId, transport, label, spaces, labels: noLabels(), session: null, online: false, revoked: false,
    gate: createSpaceGate(), live: new Set(), ticking: null, failures: 0, refreshedAt: 0, dropped: false,
    notices: createNoticeRelay({
      userId: person.userId,
      sink: () => options.notices?.(),
      timing,
      saved,
      changed: () => {
        try { save(person); }
        catch { console.error("[joined-servers] joined-server state could not be saved"); }
      },
    }),
  });

  const save = (person: Person): void => {
    if (person.removed) return;
    const dir = personDir(person.userId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(options.rootDir(), 0o700);
    chmodSync(dir, 0o700);
    const file = join(dir, "account.json");
    writeFileSync(`${file}.tmp`, JSON.stringify({
      userId: person.userId,
      unsynced: person.unsynced,
      connections: [...person.connections.values()].map((conn) => ({
        connectionId: conn.connectionId, transport: conn.transport, label: conn.label, spaces: conn.spaces.map(savedSpace),
        ...(Object.keys(conn.labels).length ? { labels: conn.labels } : {}), notices: conn.notices.saved(),
        ...(conn.remoteUserId ? { remoteUserId: conn.remoteUserId } : {}),
      })),
    }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };

  const readAccount = (file: string): Record<string, unknown> | null => {
    try {
      return record(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("[joined-servers] unreadable joined-server state");
      return null;
    }
  };

  /** State a transport kept before this package existed, handed over once. */
  const adoptLegacy = (userId: string): Record<string, unknown>[] => {
    const entries: Record<string, unknown>[] = [];
    let unsynced = false;
    for (const transport of transports.values()) {
      let legacy: Record<string, unknown> | null = null;
      try { legacy = transport.takeLegacyAccount?.(userId) ?? null; }
      catch { console.error("[joined-servers] a transport could not hand over its old state"); }
      if (!legacy || legacy.userId !== userId) continue;
      if (legacy.unsynced === true) unsynced = true;
      for (const entry of Array.isArray(legacy.connections) ? legacy.connections : []) {
        entries.push({ ...record(entry), transport: transport.kind });
      }
    }
    return unsynced ? [...entries, { unsynced: true }] : entries;
  };

  /** Lets every transport drop its old copy once ours is on disk. */
  const retireLegacy = (userId: string): void => {
    for (const transport of transports.values()) {
      try { transport.retireLegacyAccount?.(userId); }
      catch { console.error("[joined-servers] a transport could not retire its old state"); }
    }
  };

  const restore = (person: Person, entries: unknown[]): void => {
    for (const entry of entries) {
      const conn = record(entry);
      if (typeof conn.connectionId !== "string" || !CONNECTION_ID.test(conn.connectionId)) continue;
      if (typeof conn.transport !== "string" || !TRANSPORT_KIND.test(conn.transport)) continue;
      if (person.connections.has(conn.connectionId)) continue;
      const restored = newConnection(person, conn.connectionId, conn.transport, text(conn.label), remoteSpaces(conn.spaces), conn.notices);
      restored.labels = savedLabels(conn.labels, restored.spaces);
      if (typeof conn.remoteUserId === "string" && conn.remoteUserId) restored.remoteUserId = conn.remoteUserId;
      person.connections.set(conn.connectionId, restored);
    }
  };

  const load = (userId: string, create: boolean): Person | undefined => {
    const known = people.get(userId);
    if (known) return known;
    if (!enabled || removing.has(userId)) return undefined;
    if (!create && absent.has(userId)) return undefined;
    const saved = readAccount(join(personDir(userId), "account.json"));
    const mine = saved?.userId === userId ? saved : null;
    const handed = adoptLegacy(userId);
    if (!mine && !handed.length && !create) {
      absent.add(userId);
      return undefined;
    }
    absent.delete(userId);
    const person: Person = {
      userId, connections: new Map(), attempts: new Map(), confirming: new Set(),
      started: false, unsynced: mine?.unsynced === true || handed.some((entry) => entry.unsynced === true), removed: false,
    };
    restore(person, Array.isArray(mine?.connections) ? mine.connections : []);
    restore(person, handed);
    people.set(userId, person);
    if (!mine || handed.length) {
      save(person);
      if (handed.length) retireLegacy(userId);
    }
    return person;
  };

  /** The person's state when they have any, loaded and running. */
  const known = (userId: string): Person | undefined => {
    if (!enabled) return undefined;
    const loaded = people.has(userId);
    const person = people.get(userId) ?? load(userId, false);
    if (person && !loaded && (person.connections.size || person.unsynced)) startPerson(person);
    return person;
  };

  const goOffline = (conn: Connection): void => {
    conn.notices.offline();
    conn.online = false;
    conn.session = null;
    conn.spaceHeader = undefined;
    conn.activeSpaceId = undefined;
    for (const cut of [...conn.live]) cut();
    conn.live.clear();
  };

  const transportOf = (conn: Pick<Connection, "transport">): JoinedTransport => {
    const transport = transports.get(conn.transport);
    if (!transport) throw new JoinedError(503, "unavailable", "Joining other servers is not available right now.");
    return transport;
  };

  /** Lets every transport release what it holds open for a person who has
   *  nothing left to hold. */
  const releaseIfIdle = async (person: Person): Promise<void> => {
    if (person.connections.size || person.attempts.size) return;
    person.started = false;
    await releaseAll(person.userId);
  };

  const releaseAll = async (userId: string): Promise<void> => {
    await Promise.all([...transports.values()].map(async (transport) => {
      try { await transport.release(userId); } catch { /* it closes its own on exit */ }
    }));
  };

  /** Reads the other server's Spaces, and once per connection whether it
   *  honours the Space header. */
  const refresh = async (person: Person, conn: Connection): Promise<void> => {
    const session = conn.session;
    if (!session) return;
    const release = await conn.gate.shared();
    try {
      const answer = await proxyJson(session, { path: "/api/spaces", timeoutMs: timing.requestMs });
      if (conn.session !== session) return;
      conn.refreshedAt = Date.now();
      if (answer.status >= 500) throw new JoinedError(503, "unavailable", OFFLINE);
      if (answer.status !== 200) return;
      const state = record(answer.body);
      if (!Array.isArray(state.spaces)) throw new JoinedError(503, "unavailable", OFFLINE);
      const spaces = remoteSpaces(state.spaces);
      const active = typeof state.activeSpaceId === "string" ? state.activeSpaceId : undefined;
      let honoured = conn.spaceHeader;
      const other = spaces.find((space) => space.id !== active);
      if (honoured !== true && spaces.length > 1 && other) {
        const probe = await proxyJson(session, { path: "/api/spaces", spaceId: other.id, timeoutMs: timing.requestMs });
        if (conn.session !== session) return;
        const seen = record(probe.body).activeSpaceId;
        honoured = probe.status === 200 && typeof seen === "string" ? seen === other.id : undefined;
      }
      conn.activeSpaceId = active;
      const user = record(state.user).id;
      if (typeof user === "string" && user) conn.remoteUserId = user;
      conn.spaceHeader = honoured;
      conn.spaces = spaces;
      conn.labels = savedLabels(conn.labels, spaces);
      relayNotices(person, conn);
      save(person);
    } finally {
      release();
    }
  };

  const maintain = async (person: Person, conn: Connection): Promise<void> => {
    const transport = transportOf(conn);
    if (!conn.session) {
      const endpoint = await transport.open(person.userId, conn.connectionId);
      endpointTarget(endpoint);
      if (conn.dropped) return;
      conn.session = endpoint;
      await refresh(person, conn);
      conn.online = conn.session === endpoint;
      return;
    }
    const session = conn.session;
    const state = await transport.status(person.userId, conn.connectionId, session);
    if (conn.dropped || conn.session !== session) return;
    if (state === "revoked") throw new JoinedError(409, "device-revoked", "revoked");
    if (state === "offline") throw new JoinedError(503, "unavailable", OFFLINE);
    if (state === "reconnecting") {
      conn.online = false;
      // Listening starts over, with a catch-up read, once the link is back.
      conn.notices.offline();
      return;
    }
    // Back after a lost link: the other server may have restarted or changed.
    if (!conn.online) conn.spaceHeader = undefined;
    if (!conn.online || Date.now() - conn.refreshedAt >= timing.refreshMs) await refresh(person, conn);
    conn.online = conn.session === session;
  };

  /** Selects the Space the other server remembers for us, which is where an
   *  upgrade lands: the upgrade itself carries none. Call it holding the
   *  exclusive gate. Returns the refusal's status, 0 once selected. */
  const select = async (conn: Connection, session: JoinedEndpoint, spaceId: string): Promise<number> => {
    const before = conn.activeSpaceId;
    conn.activeSpaceId = undefined;
    const answer = await proxyJson(session, {
      method: "POST",
      path: `/api/spaces/${spaceId}/activate`,
      spaceId,
      timeoutMs: timing.requestMs,
    });
    // A view-only device may not switch, but may already be there.
    if (answer.status !== 200 && !(answer.status === 403 && before === spaceId)) {
      if (answer.status !== 403 && answer.status !== 404) return 503;
      conn.activeSpaceId = before;
      return answer.status;
    }
    conn.activeSpaceId = spaceId;
    return 0;
  };

  /** Hands the connection's current state to its notification relay. */
  const relayNotices = (person: Person, conn: Connection): void => {
    const session = conn.session;
    if (!options.notices || !session || !conn.online || conn.dropped || person.removed) return;
    const holds = (spaceId: string): boolean => conn.spaceHeader === true || conn.activeSpaceId === spaceId;
    conn.notices.sync({
      connectionId: conn.connectionId,
      endpoint: session,
      serverLabel: conn.label || fingerprint(conn.connectionId),
      spaces: conn.spaces.map((space) => ({
        id: space.id, name: shownName(conn, space), joinedId: joinedSpaceId(person.userId, conn.connectionId, space.id),
      })),
      async read(spaceId) {
        const release = await conn.gate.shared();
        try {
          // Without header support only the remembered Space can be asked for.
          if (conn.session !== session || !holds(spaceId)) return null;
          return await proxyJson(session, { path: "/api/notifications", spaceId, timeoutMs: timing.requestMs });
        } finally {
          release();
        }
      },
      async inSpace(spaceId, open) {
        const release = await conn.gate.exclusive();
        try {
          if (conn.session !== session) return false;
          // An older server's remembered Space is never moved for this: its
          // forwarded requests depend on it.
          if (conn.activeSpaceId !== spaceId
            && (conn.spaceHeader !== true || await select(conn, session, spaceId) !== 0)) return false;
          await open();
          return true;
        } finally {
          release();
        }
      },
    });
  };

  const schedule = (person: Person, conn: Connection, soon = false): void => {
    clearTimeout(conn.timer);
    if (!enabled || person.removed || conn.dropped || conn.revoked) return;
    const delay = conn.failures
      ? Math.min(timing.retryMinMs * 2 ** Math.min(conn.failures - 1, 20), timing.retryMaxMs)
      : soon ? 0 : timing.statusMs;
    conn.timer = setTimeout(() => { void tick(person, conn); }, delay);
    conn.timer.unref?.();
  };

  /** One step of keeping a connection open; never rejects. */
  const tick = (person: Person, conn: Connection): Promise<void> => {
    if (conn.ticking) return conn.ticking;
    clearTimeout(conn.timer);
    if (!enabled || person.removed || conn.dropped) return Promise.resolve();
    conn.ticking = (async () => {
      try {
        await maintain(person, conn);
        conn.failures = 0;
        relayNotices(person, conn);
      } catch (error) {
        if ((error as { code?: string }).code === "device-revoked") {
          conn.revoked = true;
          conn.notices.leave();
        } else conn.failures += 1;
        goOffline(conn);
      } finally {
        conn.ticking = null;
        schedule(person, conn);
      }
    })();
    return conn.ticking;
  };

  /** Brings our list in line with the transports', which own the identities. */
  const sync = async (person: Person): Promise<void> => {
    let complete = true;
    for (const transport of transports.values()) {
      let listed: Awaited<ReturnType<JoinedTransport["list"]>>;
      try { listed = await transport.list(person.userId); }
      catch (error) {
        console.error("[joined-servers] joined servers could not be listed", transport.kind, (error as { code?: string }).code ?? "error");
        complete = false;
        continue;
      }
      if (!Array.isArray(listed)) continue;
      const present = new Set<string>();
      for (const item of listed) {
        if (typeof item.id !== "string" || !CONNECTION_ID.test(item.id)) continue;
        const own = person.connections.get(item.id);
        if (own && own.transport !== transport.kind) continue;
        present.add(item.id);
        const conn = own ?? newConnection(person, item.id, transport.kind, "");
        conn.label = text(item.label);
        conn.revoked = item.revoked === true;
        if (conn.revoked) conn.notices.leave();
        person.connections.set(item.id, conn);
      }
      for (const [id, conn] of person.connections) {
        if (conn.transport !== transport.kind || present.has(id)) continue;
        conn.dropped = true;
        clearTimeout(conn.timer);
        conn.notices.leave();
        goOffline(conn);
        person.connections.delete(id);
      }
    }
    if (complete) person.unsynced = false;
    save(person);
  };

  const startPerson = (person: Person): void => {
    if (person.started) return;
    person.started = true;
    void (async () => {
      try {
        await sync(person);
      } catch (error) {
        console.error("[joined-servers] joined servers could not be listed", (error as { code?: string }).code ?? "error");
      }
      for (const conn of person.connections.values()) void tick(person, conn);
    })();
  };

  const stopPerson = async (person: Person): Promise<void> => {
    for (const conn of person.connections.values()) {
      conn.dropped = true;
      clearTimeout(conn.timer);
      goOffline(conn);
    }
    await releaseAll(person.userId);
  };

  const serverDto = (conn: Connection): JoinedServer => ({
    connectionId: conn.connectionId,
    label: conn.label || fingerprint(conn.connectionId),
    fingerprint: fingerprint(conn.connectionId),
    online: conn.online,
  });

  const joinedDto = (userId: string, conn: Connection, space: RemoteSpace): JoinedSpace => ({
    ...space,
    id: joinedSpaceId(userId, conn.connectionId, space.id),
    serverLabel: conn.label || fingerprint(conn.connectionId),
    displayName: shownName(conn, space),
    ...(conn.labels[space.id] ? { label: conn.labels[space.id] } : {}),
    connectionId: conn.connectionId,
    online: conn.online,
    ...(conn.remoteUserId ? { remoteUserId: conn.remoteUserId } : {}),
  });

  const spacesOf = (userId: string, conn: Connection): JoinedSpace[] =>
    conn.spaces.map((space) => joinedDto(userId, conn, space));

  const list = (userId: string): JoinedSpace[] => {
    const person = known(userId);
    return person ? [...person.connections.values()].flatMap((conn) => spacesOf(userId, conn)) : [];
  };

  const locate = (userId: string, id: string): { person: Person; conn: Connection; space: RemoteSpace } | undefined => {
    const person = known(userId);
    if (!person) return undefined;
    for (const conn of person.connections.values()) {
      const space = conn.spaces.find((candidate) => joinedSpaceId(userId, conn.connectionId, candidate.id) === id);
      if (space) return { person, conn, space };
    }
    return undefined;
  };

  const tracker = (conn: Connection) => (cut: () => void): (() => void) => {
    conn.live.add(cut);
    return () => { conn.live.delete(cut); };
  };

  /** Something on the way failed: check the connection now, not at the next poll. */
  const suspect = (person: Person, conn: Connection): void => {
    if (!conn.failures && !conn.ticking) schedule(person, conn, true);
  };

  const service: JoinedSpacesService = {
    list,
    get: (userId, id) => {
      const found = locate(userId, id);
      return found && joinedDto(userId, found.conn, found.space);
    },
    async forwardHttp(userId, id, { method: rawMethod, path, req, res }) {
      const found = locate(userId, id);
      const method = rawMethod.toUpperCase();
      if (!found || !path.startsWith("/api/")) {
        req.resume();
        sendError(res, 404, "not-found", UNKNOWN_SPACE);
        return;
      }
      const { person, conn, space } = found;
      const session = conn.session;
      if (!METHODS.has(method)) {
        req.resume();
        sendError(res, 405, "invalid-input", "That method cannot be forwarded.");
        return;
      }
      if (!conn.online || !session) {
        req.resume();
        sendError(res, 503, "unavailable", OFFLINE);
        return;
      }
      const body = await readBody(req, FORWARD_BODY_LIMIT);
      if (body === "aborted") {
        res.destroy();
        return;
      }
      if (body === "too-large") {
        res.setHeader("connection", "close");
        sendError(res, 413, "payload-too-large", "That request is too large to send to the other server.");
        return;
      }
      const selection = method !== "GET" && method !== "HEAD" && method !== "OPTIONS"
        ? SELECTS_SPACE.exec(path.split("?")[0]!) : null;
      const legacy = conn.spaceHeader !== true;
      // A request that moves the remembered Space goes alone. Without header
      // support every other one rides on that Space, so it must not move
      // until the other server has started answering.
      const release = selection ? await conn.gate.exclusive() : legacy ? await conn.gate.shared() : null;
      if (conn.session !== session || !conn.online) {
        release?.();
        sendError(res, 503, "unavailable", OFFLINE);
        return;
      }
      if (conn.spaceHeader !== true && conn.activeSpaceId !== space.id) {
        release?.();
        sendError(res, 503, "unavailable", UPDATE_NEEDED);
        return;
      }
      if (selection) conn.activeSpaceId = undefined;
      await relayHttp(session, {
        method,
        path,
        headers: {
          ...forwardedRequestHeaders(req.headers),
          "x-polyth-space": space.id,
          ...(MUTATIONS.has(method) || body.length ? { "content-length": body.length } : {}),
        },
        body: body.length ? body : null,
        res,
        ...(release ? { headerTimeoutMs: timing.heldMs } : {}),
        answered(status) {
          if (selection) {
            if (selection[1] && status === 200) conn.activeSpaceId = selection[1];
            else {
              conn.refreshedAt = 0;
              suspect(person, conn);
            }
          }
          if (status === 0 && !res.destroyed) suspect(person, conn);
          release?.();
          // Read or cleared through here: withdraw it here without waiting.
          if (status === 200 && method === "POST" && path.startsWith("/api/notifications/")) conn.notices.refresh(space.id);
        },
        track: tracker(conn),
        unavailable: OFFLINE,
      });
    },
    async forwardUpgrade(userId, id, { path, req, socket, head }) {
      socket.on("error", () => {});
      const found = locate(userId, id);
      if (!found || !/^\/ws(?:[/?][\x21-\x7e]*)?$/.test(path)) {
        refuseUpgrade(socket, 404);
        return;
      }
      const { person, conn, space } = found;
      const session = conn.session;
      if (!conn.online || !session) {
        refuseUpgrade(socket, 503);
        return;
      }
      // The upgrade carries no Space: the other server takes the one it
      // remembers, so it is selected first and stays selected until the 101.
      const release = await conn.gate.exclusive();
      try {
        if (conn.session !== session || socket.destroyed) {
          refuseUpgrade(socket, 503);
          return;
        }
        const refused = await select(conn, session, space.id);
        if (refused) {
          if (refused === 503) {
            conn.refreshedAt = 0;
            suspect(person, conn);
          }
          refuseUpgrade(socket, refused);
          return;
        }
        if (conn.session !== session) {
          refuseUpgrade(socket, 503);
          return;
        }
        await relayUpgrade(session, { path, req, socket, head, timeoutMs: timing.heldMs, track: tracker(conn) });
      } catch {
        refuseUpgrade(socket, 503);
        conn.refreshedAt = 0;
        suspect(person, conn);
      } finally {
        release();
      }
    },
  };

  /** The person a route acts for; throws when this server cannot join. */
  const acting = (userId: string): Person => {
    const person = load(userId, true);
    if (!person) throw new JoinedError(503, "unavailable", "Joining other servers is not available right now.");
    return person;
  };

  const existing = (userId: string, connectionId: string): { person: Person; conn: Connection } => {
    const person = load(userId, false);
    const conn = person?.connections.get(connectionId);
    if (!person || !conn) throw new JoinedError(404, "not-found", "unknown server");
    return { person, conn };
  };

  const ownAttempt = (userId: string, attemptId: string): { person: Person; transport: JoinedTransport } => {
    const person = load(userId, false);
    const attempt = person?.attempts.get(attemptId);
    const transport = attempt && transports.get(attempt.transport);
    if (!person || !attempt || !transport || attempt.expiry <= Date.now()) {
      throw new JoinedError(404, "not-found", "unknown pairing");
    }
    return { person, transport };
  };

  const expireAttempts = (person: Person): void => {
    for (const [id, attempt] of person.attempts) if (attempt.expiry <= Date.now()) person.attempts.delete(id);
  };

  /** The transport that recognises what the person typed or pasted. */
  const accepting = (input: string): JoinedTransport => {
    for (const transport of transports.values()) {
      let accepted = false;
      try { accepted = transport.accepts(input); } catch { /* a faulty transport accepts nothing */ }
      if (accepted) return transport;
    }
    throw new JoinedError(400, "pairing-invalid", "That pairing link is not valid.");
  };

  return {
    service,

    /** Where transports register; each one is released when its handle is disposed. */
    transports: {
      contribute(transport: JoinedTransport): Disposable {
        if (!TRANSPORT_KIND.test(transport.kind) || transports.has(transport.kind)) {
          throw new Error(`joined transport "${transport.kind}" is invalid or already contributed`);
        }
        transports.set(transport.kind, transport);
        absent.clear();
        for (const person of people.values()) {
          // State this transport kept before this package existed, and its
          // connections, which may have been waiting for it.
          const handed = adoptLegacy(person.userId);
          restore(person, handed);
          if (handed.some((entry) => entry.unsynced === true)) person.unsynced = true;
          if (handed.length) {
            save(person);
            retireLegacy(person.userId);
          }
          person.started = false;
          startPerson(person);
        }
        // People only this transport knew about so far: open their
        // connections now, not when they next visit, so notices keep coming.
        let legacyIds: string[] = [];
        try { legacyIds = transport.legacyUserIds?.() ?? []; }
        catch { console.error("[joined-servers] a transport could not list its old state"); }
        for (const userId of legacyIds) if (!people.has(userId)) known(userId);
        return {
          dispose() {
            if (transports.get(transport.kind) !== transport) return;
            transports.delete(transport.kind);
            for (const person of people.values()) {
              for (const conn of person.connections.values()) if (conn.transport === transport.kind) goOffline(conn);
              for (const [id, attempt] of person.attempts) if (attempt.transport === transport.kind) person.attempts.delete(id);
            }
          },
        };
      },
    } satisfies JoinedTransports,

    /** This server's own name, from the first transport that has one. */
    serverName(): string {
      for (const transport of transports.values()) {
        const name = transport.serverName?.();
        if (name) return name;
      }
      return "";
    },

    overview(userId: string): { servers: JoinedServer[]; spaces: JoinedSpace[] } {
      const person = known(userId);
      return {
        servers: person ? [...person.connections.values()].map(serverDto) : [],
        spaces: list(userId),
      };
    },

    async parse(userId: string, input: string, context: JoinedJoinContext = { instanceOwner: false }) {
      const transport = accepting(input);
      acting(userId);
      return { hostLabel: text((await transport.parse(userId, input, context)).label) };
    },

    async begin(userId: string, input: string, context: JoinedJoinContext = { instanceOwner: false }): Promise<JoinedJoinAttempt> {
      const transport = accepting(input);
      const person = acting(userId);
      expireAttempts(person);
      if (person.attempts.size >= MAX_ATTEMPTS) {
        throw new JoinedError(429, "request-rate-limited", "Too many pairings are waiting. Cancel one first.");
      }
      const begun = await transport.begin(userId, input, options.deviceLabel(), context);
      if (typeof begun?.attemptId !== "string" || !begun.attemptId) {
        throw new JoinedError(503, "unavailable", "The pairing did not start.");
      }
      // A transport that knows when its own authorization lapses says so (bounded).
      const now = Date.now();
      const expiry = Number.isFinite(begun.expiresAt) && begun.expiresAt > now
        ? Math.min(begun.expiresAt, now + 2 * ATTEMPT_TTL_MS) : now + ATTEMPT_TTL_MS;
      person.attempts.set(begun.attemptId, { expiry, transport: transport.kind });
      return begun;
    },

    async confirm(userId: string, attemptId: string): Promise<{ server: JoinedServer; spaces: JoinedSpace[] }> {
      const { person, transport } = ownAttempt(userId, attemptId);
      if (person.confirming.has(attemptId)) {
        throw new JoinedError(409, "conflict", "This pairing is already being confirmed.");
      }
      person.confirming.add(attemptId);
      person.unsynced = true;
      save(person);
      let confirmed: Awaited<ReturnType<JoinedTransport["confirm"]>>;
      try {
        confirmed = await transport.confirm(userId, attemptId);
        if (!CONNECTION_ID.test(String(confirmed?.id))) throw new JoinedError(503, "unavailable", "The pairing did not finish.");
      } catch (error) {
        // Still waiting for the other server's decision: the attempt stays and
        // the person's UI calls confirm again.
        if ((error as { code?: unknown } | null)?.code === "authorization-pending") throw error;
        person.attempts.delete(attemptId);
        await releaseIfIdle(person);
        throw error;
      } finally {
        person.confirming.delete(attemptId);
      }
      person.attempts.delete(attemptId);
      const connectionId = confirmed.id;
      const previous = person.connections.get(connectionId);
      const conn = previous ?? newConnection(person, connectionId, transport.kind, "");
      conn.transport = transport.kind;
      person.connections.set(connectionId, conn);
      person.started = true;
      // Paired again: whatever the old session was, it is replaced.
      await conn.ticking;
      goOffline(conn);
      conn.revoked = false;
      conn.failures = 0;
      conn.label = text(confirmed.label) || conn.label;
      person.unsynced = false;
      save(person);
      await tick(person, conn);
      return { server: serverDto(conn), spaces: spacesOf(userId, conn) };
    },

    async cancel(userId: string, attemptId: string): Promise<void> {
      const { person, transport } = ownAttempt(userId, attemptId);
      await transport.cancel(userId, attemptId);
      person.attempts.delete(attemptId);
      await releaseIfIdle(person);
    },

    async rename(userId: string, connectionId: string, label: string): Promise<JoinedServer> {
      const { person, conn } = existing(userId, connectionId);
      const renamed = await transportOf(conn).rename(userId, connectionId, label);
      conn.label = text(renamed.label);
      relayNotices(person, conn);
      save(person);
      return serverDto(conn);
    },

    /** Sets or clears (empty) this person's own name for one of their joined Spaces. */
    setSpaceLabel(userId: string, connectionId: string, joinedId: string, label: string): JoinedSpace {
      const { person, conn } = existing(userId, connectionId);
      const space = conn.spaces.find((candidate) => joinedSpaceId(userId, connectionId, candidate.id) === joinedId);
      if (!space) throw new JoinedError(404, "not-found", "unknown server");
      const clean = cleanServerName(label);
      if (clean) conn.labels[space.id] = clean;
      else delete conn.labels[space.id];
      relayNotices(person, conn);
      save(person);
      return joinedDto(userId, conn, space);
    },

    /** Disconnects and forgets one server, its device identity included. */
    async remove(userId: string, connectionId: string): Promise<void> {
      const { person, conn } = existing(userId, connectionId);
      const transport = transportOf(conn);
      conn.dropped = true;
      clearTimeout(conn.timer);
      goOffline(conn);
      await conn.ticking;
      try {
        await transport.forget(userId, connectionId);
      } catch (error) {
        conn.dropped = false;
        schedule(person, conn, true);
        throw error;
      }
      conn.notices.leave();
      goOffline(conn);
      person.connections.delete(connectionId);
      save(person);
      await releaseIfIdle(person);
    },

    /** The account is being removed: its transports drop what they keep and the keys go. */
    async removeAccount(userId: string): Promise<void> {
      removing.add(userId);
      try {
        const person = people.get(userId);
        if (person) {
          person.removed = true;
          people.delete(userId);
          await stopPerson(person);
        }
        absent.delete(userId);
        await Promise.all([...transports.values()].map(async (transport) => {
          try { await transport.removeAccount(userId); } catch { console.error("[joined-servers] a transport could not remove an account", transport.kind); }
        }));
        await rm(personDir(userId), { recursive: true, force: true, maxRetries: 3 });
      } finally {
        // Held a little longer: the credential goes only after the listeners.
        setTimeout(() => removing.delete(userId), 60_000).unref();
      }
    },

    /** Opens the connections of everyone who has any. */
    start(): void {
      if (enabled) return;
      enabled = true;
      let names: string[] = [];
      try {
        names = readdirSync(options.rootDir());
      } catch { /* nobody joined anything yet */ }
      for (const name of names) {
        const userId = readAccount(join(options.rootDir(), name, "account.json"))?.userId;
        if (typeof userId !== "string" || personDir(userId) !== join(options.rootDir(), name)) continue;
        known(userId);
      }
      // Transports contributed before start: people only they knew about.
      for (const transport of transports.values()) {
        let legacyIds: string[] = [];
        try { legacyIds = transport.legacyUserIds?.() ?? []; }
        catch { console.error("[joined-servers] a transport could not list its old state"); }
        for (const userId of legacyIds) if (!people.has(userId)) known(userId);
      }
    },

    async stop(): Promise<void> {
      enabled = false;
      absent.clear();
      const all = [...people.values()];
      people.clear();
      await Promise.all(all.map(stopPerson));
    },
  };
}

export type JoinedSpaces = ReturnType<typeof createJoinedSpaces>;
