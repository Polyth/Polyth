// Polyth Link as one transport of the joined-servers package: this server is
// each person's Link client (one client process and one set of device keys per
// person, one permanently open connection per joined server). The joined-servers
// core owns the cached Spaces, labels, forwarding and notices; this file owns
// only what the Link client owns: identities, pairing and the loopback proxy.
//
//   <rootDir>/<sha256(userId) 32>/client/        owned by polyth-link-client
//   <rootDir>/<sha256(userId) 32>/account.json   the core's old view, handed over once
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { isPairingLink, pairingLinkFromText } from "@polyth/pairing-qr";
import type {
  JoinedJoinAttempt,
  JoinedTransport,
  JoinedTransportConnection,
  JoinedTransportState,
} from "@polyth/plugins";
import { createLinkClientProcess, resolveClientBinary, type LinkClientProcess } from "./joinedClient.ts";

const LOOPBACK = "127.0.0.1";
const BOOTSTRAP_PREFIX = "/__polyth_boot/";
const REQUEST_MS = 20_000;
const ATTEMPT_TTL_MS = 5 * 60_000;
const CONNECTION_ID = /^[A-Za-z0-9_-]{1,128}$/;

const UNREACHABLE = "The other Polyth server is not reachable right now. Check that it is running and online, then try again.";
const LINK_GONE = "That link no longer works: it expired or was already used, or its owner cancelled it (closing the pairing window or making a newer invitation does that). Ask the owner for a new link.";
const NOT_APPROVED = "The owner of that server did not approve in time, so the link expired. Ask for a new link and join while the owner has the pairing window open.";

/** What the Link client's error codes mean to the person pairing. */
const CLIENT_ERRORS: Readonly<Record<string, readonly [number, string]>> = {
  "pairing-invalid": [400, "That pairing link is not valid."],
  "pairing-expired": [410, LINK_GONE],
  "pairing-claimed": [409, "That pairing link was already used."],
  "pairing-rejected": [409, "The other server rejected the pairing."],
  "pairing-cancelled": [409, "The pairing was cancelled."],
  "pairing-storage-failed": [500, "The pairing could not be saved."],
  "host-identity-mismatch": [409, "The server that answered is not the one in the pairing link."],
  "device-unknown": [404, "unknown server"],
  "device-revoked": [409, "The other server revoked this connection."],
  // The client runs here: these are this server's problem, not the other one's.
  "link-client-start-failed": [503, "The Polyth Link client on this server could not start. It may be older than this Polyth: update or rebuild it, then try again."],
  "link-client-exited": [503, "The Polyth Link client on this server stopped. Try again."],
};

export type LinkStep = "parse" | "begin" | "confirm" | "cancel" | "manage";

/** Codes whose meaning depends on the step that met them. */
const STEP_ERRORS: Readonly<Partial<Record<LinkStep, Readonly<Record<string, readonly [number, string]>>>>> = {
  // An older host drops the connection without a reason when the link was
  // cancelled, rejected, expired or claimed; it answered, so it is reachable.
  begin: {
    "transport-protocol-error": [410, LINK_GONE],
  },
  // Waiting for the owner: a host lets an unapproved pairing go when the link
  // expires, which reaches the client as a lost or silent connection.
  confirm: {
    "transport-timeout": [410, NOT_APPROVED],
    "transport-protocol-error": [410, NOT_APPROVED],
    "transport-outcome-unknown": [410, NOT_APPROVED],
    "link-client-timeout": [410, NOT_APPROVED],
  },
};

/** What a code from the Link client means at this step. */
export function joinErrorFor(step: LinkStep, code: string): readonly [number, string] {
  return STEP_ERRORS[step]?.[code] ?? CLIENT_ERRORS[code] ?? [503, UNREACHABLE];
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? value as Record<string, unknown> : {};

const text = (value: unknown, limit = 200): string => typeof value === "string" ? value.slice(0, limit) : "";

/** An error the joined-servers routes answer as `status` with `code` and this
 *  message, so the person sees what went wrong. */
const refusal = (status: number, code: string, message: string): Error =>
  Object.assign(new Error(message), { status, code });

const failure = (code: string): Error => Object.assign(new Error(code), { code });

/** Consumes the one-shot nonce of a bootstrap URL: its POST answers with the
 *  proxy session cookie. */
export function claimProxySession(bootstrapUrl: unknown, timeoutMs: number): Promise<{ port: number; cookie: string }> {
  const url = typeof bootstrapUrl === "string" ? URL.parse(bootstrapUrl) : null;
  const port = Number(url?.port);
  if (!url || url.protocol !== "http:" || url.hostname !== LOOPBACK || !port || !url.pathname.startsWith(BOOTSTRAP_PREFIX)) {
    return Promise.reject(failure("proxy-bootstrap-invalid"));
  }
  return new Promise((resolve, reject) => {
    const claim = request({
      host: LOOPBACK, port, method: "POST", path: url.pathname, agent: false,
      headers: { "content-length": "0" }, signal: AbortSignal.timeout(timeoutMs),
    });
    claim.once("response", (answer) => {
      answer.resume();
      const cookie = answer.headers["set-cookie"]?.[0]?.split(";")[0]?.trim();
      if ((answer.statusCode ?? 500) >= 300 || !cookie) reject(failure("proxy-bootstrap-invalid"));
      else resolve({ port, cookie });
    });
    claim.once("error", () => reject(failure("transport-unavailable")));
    claim.end();
  });
}

interface PersonState {
  client: LinkClientProcess | null;
  /** Bumped when the client process ends: its proxies died with it. */
  generation: number;
  /** Endpoints opened by this client: connection id → generation. */
  opened: Map<string, number>;
}

export interface LinkTransport extends JoinedTransport {
  /** Stops every person's client; the transport stays usable. */
  closeAll(): Promise<void>;
}

export function createLinkTransport(options: {
  /** The directory holding every person's data: outside every Space. */
  rootDir: () => string;
  /** This server's own name as its owner chose it; "" when none. */
  serverName: () => string;
  env?: NodeJS.ProcessEnv;
  requestMs?: number;
}): LinkTransport {
  const people = new Map<string, PersonState>();
  const requestMs = options.requestMs ?? REQUEST_MS;
  const personDir = (userId: string): string => join(options.rootDir(), sha256(userId).slice(0, 32));

  const stateOf = (userId: string): PersonState => {
    let state = people.get(userId);
    if (!state) people.set(userId, state = { client: null, generation: 0, opened: new Map() });
    return state;
  };

  const clientFor = (userId: string): LinkClientProcess => {
    const state = stateOf(userId);
    if (state.client) return state.client;
    const binary = resolveClientBinary(options.env ? { env: options.env } : {});
    if (!binary) throw refusal(503, "unavailable", "The Polyth Link client is not installed on this server.");
    const dir = personDir(userId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(options.rootDir(), 0o700);
    chmodSync(dir, 0o700);
    const client = createLinkClientProcess({
      binary,
      dataDir: join(dir, "client"),
      ...(options.env ? { env: options.env } : {}),
    });
    client.onExit(() => {
      if (state.client !== client) return;
      // The proxies died with it; the next `open` starts it again.
      state.generation += 1;
      state.opened.clear();
    });
    state.client = client;
    return client;
  };

  const close = async (userId: string): Promise<void> => {
    const state = people.get(userId);
    const client = state?.client;
    if (!state || !client) return;
    state.client = null;
    state.generation += 1;
    state.opened.clear();
    await client.close();
  };

  /** Runs one step against the client; its codes become what the person reads. */
  const run = async <T>(step: LinkStep, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code !== "string" || !/^(?:pairing|host|device|transport|relay|direct|proxy|request|link-client)-/.test(code)) throw error;
      const [status, message] = joinErrorFor(step, code);
      throw refusal(status, code, message);
    }
  };

  const canonical = (input: string): string => pairingLinkFromText(input) ?? input.trim();

  const connectionOf = (item: Record<string, unknown>): JoinedTransportConnection => ({
    id: text(item.id, 256), label: text(item.hostLabel), revoked: item.revoked === true,
  });

  const transport: LinkTransport = {
    kind: "link",

    accepts: (input) => pairingLinkFromText(input) !== null || isPairingLink(input),

    async list(userId) {
      const listed = await clientFor(userId).invoke("connections.list");
      return Array.isArray(listed) ? listed.map((entry) => connectionOf(record(entry))).filter((item) => CONNECTION_ID.test(item.id)) : [];
    },

    async open(userId, connectionId) {
      const state = stateOf(userId);
      const client = clientFor(userId);
      const generation = state.generation;
      const connected = record(await client.invoke("connect", { connectionId }));
      const session = await claimProxySession(connected.bootstrapUrl, requestMs);
      if (state.generation === generation) state.opened.set(connectionId, generation);
      return { origin: `http://${LOOPBACK}:${session.port}`, auth: { cookie: session.cookie } };
    },

    async status(userId, connectionId, endpoint): Promise<JoinedTransportState> {
      const state = stateOf(userId);
      if (state.opened.get(connectionId) !== state.generation) return "offline";
      const port = URL.parse(endpoint.origin)?.port ?? "";
      const status = record(await clientFor(userId).invoke("status", { connectionId }));
      if (status.state === "revoked") return "revoked";
      if (status.state !== "connected" || (typeof status.origin === "string" && !status.origin.endsWith(`:${port}`))) return "offline";
      return status.reconnecting === true ? "reconnecting" : "connected";
    },

    async parse(userId, input) {
      return run("parse", async () => {
        const parsed = record(await clientFor(userId).invoke("pairing.parse", { ticket: canonical(input) }));
        return { label: text(parsed.hostLabel) };
      });
    },

    async begin(userId, input, deviceLabel): Promise<JoinedJoinAttempt> {
      return run("begin", async () => {
        const client = clientFor(userId);
        const ticket = canonical(input);
        const parsed = record(await client.invoke("pairing.parse", { ticket }));
        const begun = record(await client.invoke("pairing.begin", { ticket, label: deviceLabel }));
        if (typeof begun.attemptId !== "string" || !begun.attemptId) throw refusal(503, "unavailable", "The pairing did not start.");
        const words = Array.isArray(begun.safetyPhrase) ? begun.safetyPhrase.filter((word): word is string => typeof word === "string") : [];
        return {
          attemptId: begun.attemptId,
          transport: "link",
          step: "confirm",
          // An invitation ticket has nobody on the other side to compare words
          // with; the inviting server confirms it by itself.
          detail: {
            words: words.join(" "),
            fingerprint: text(parsed.hostFingerprint),
            invitation: parsed.invitation === true ? "1" : "0",
          },
          expiresAt: Date.now() + ATTEMPT_TTL_MS,
        };
      });
    },

    async confirm(userId, attemptId): Promise<JoinedTransportConnection> {
      return run("confirm", async () => {
        const client = clientFor(userId);
        const confirmed = record(await client.invoke("pairing.confirm", { attemptId }));
        const id = text(confirmed.connectionId, 256);
        if (!CONNECTION_ID.test(id)) throw refusal(503, "unavailable", "The pairing did not finish.");
        let label = "";
        try {
          const listed = await client.invoke("connections.list");
          label = text(Array.isArray(listed) ? listed.map(record).find((entry) => entry.id === id)?.hostLabel : "");
        } catch { /* the fingerprint stands in until the next start */ }
        return { id, label, revoked: false };
      });
    },

    async cancel(userId, attemptId) {
      await run("cancel", async () => { await clientFor(userId).invoke("pairing.cancel", { attemptId }); });
    },

    async rename(userId, connectionId, label) {
      return run("manage", async () => {
        const renamed = record(await clientFor(userId).invoke("connections.rename", { connectionId, label }));
        return { id: connectionId, label: text(renamed.hostLabel), revoked: false };
      });
    },

    async forget(userId, connectionId) {
      await run("manage", async () => {
        await clientFor(userId).invoke("forget", { connectionId });
        stateOf(userId).opened.delete(connectionId);
      });
    },

    release: close,

    async removeAccount(userId) {
      await close(userId);
      people.delete(userId);
      await rm(personDir(userId), { recursive: true, force: true, maxRetries: 3 });
    },

    legacyUserIds() {
      let names: string[] = [];
      try { names = readdirSync(options.rootDir()); } catch { return []; }
      return names.flatMap((name) => {
        const file = join(options.rootDir(), name, "account.json");
        if (!existsSync(file)) return [];
        try {
          const userId = record(JSON.parse(readFileSync(file, "utf8"))).userId;
          // Only a file filed under its own owner's directory speaks for them.
          return typeof userId === "string" && personDir(userId) === join(options.rootDir(), name) ? [userId] : [];
        } catch {
          return [];
        }
      });
    },

    takeLegacyAccount(userId) {
      const file = join(personDir(userId), "account.json");
      if (!existsSync(file)) return null;
      try {
        return record(JSON.parse(readFileSync(file, "utf8")));
      } catch {
        return null;
      }
    },

    retireLegacyAccount(userId) {
      const file = join(personDir(userId), "account.json");
      try { renameSync(file, `${file}.migrated`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    },

    serverName: () => options.serverName(),

    async closeAll() {
      await Promise.all([...people.keys()].map(close));
    },
  };
  return transport;
}
