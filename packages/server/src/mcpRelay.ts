// How a harness reaches an MCP server somebody signed in to.
//
// Harnesses take a server as an address and fixed headers when they start, and
// run without a browser. Access to a signed-in service ends after minutes or
// hours and is replaced on renewal, so handing it over would leave a running
// chat with access that stopped working. The harness gets this loopback
// address and a bearer of its own instead; the service's tokens stay here.
//
// This is not a general proxy. A bearer names one configured server in one
// Space, and every request asks the owner of that configuration again whether
// it still holds. The destination is always that server's configured address.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RouteRequest } from "@polyth/contracts";
import { openPinnedHttp, type PinnedHttpStream } from "@polyth/outbound";
import { atomicWriteSync } from "@polyth/plugins/atomic-write";
import { bearerChallenge, MCP_USER_AGENT, signInErrorCode } from "./mcpOauth.ts";

export const MCP_RELAY_PATH = "/internal/mcp";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_TOKEN = 4_096;
/** Silence after which a call is given up. A server may think for minutes. */
const CALL_IDLE_MS = 10 * 60_000;
/** Open requests one bearer may hold: a chat's calls and its event stream. */
const MAX_OPEN = 64;
const REQUEST_HEADERS = ["accept", "content-type", "last-event-id", "mcp-session-id", "mcp-protocol-version", "mcp-method", "mcp-name"];
const RESPONSE_HEADERS = ["content-type", "content-encoding", "cache-control", "mcp-session-id", "retry-after", "allow"];

/** What a bearer stands for. Ids only, never a secret. */
export interface McpRelayClaims {
  spaceId: string;
  serverId: string;
  grantId: string;
  projectId?: string;
  /** A person's own server: them, and the private chat it was given to. */
  userId?: string;
  sessionId?: string;
}

export interface McpRelayTarget {
  name: string;
  url: URL;
  addresses: readonly string[];
  /** The server's configured headers, without the access itself. */
  headers: Record<string, string>;
  access(rejected?: string): Promise<string>;
  refused(): void;
  narrow(scope: string): void;
}

export interface McpRelay {
  /** The transport to give a harness. The same claims always give the same bearer. */
  transport(claims: McpRelayClaims): { url: string; authorization: string };
  route(rc: RouteRequest): Promise<boolean>;
}

/** This installation's signing key. Made once: a new one would take signed-in
 *  servers away from every harness that is already set up. */
export function mcpRelayKey(dataDir: string): Buffer {
  const file = join(dataDir, "mcp-relay.key");
  try {
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
    if (key.length === 32) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const key = randomBytes(32);
  atomicWriteSync(file, key.toString("base64"), 0o600);
  return key;
}

const FIELDS = ["spaceId", "serverId", "grantId", "projectId", "userId", "sessionId"] as const;

const readBody = (rc: RouteRequest): Promise<Buffer | null> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = [];
  let size = 0;
  rc.req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) { rc.req.pause(); resolve(null); return; }
    chunks.push(chunk);
  });
  rc.req.on("end", () => resolve(Buffer.concat(chunks, size)));
  rc.req.on("error", reject);
});

/** Ids of the requests in a JSON-RPC body; notifications and replies have none. */
const requestIds = (body: Buffer): Array<string | number> => {
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { return []; }
  return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((message) => {
    const { id, method } = (message ?? {}) as { id?: unknown; method?: unknown };
    return typeof method === "string" && (typeof id === "string" || typeof id === "number") ? [id] : [];
  });
};

export function createMcpRelay(options: {
  /** Signs bearers; stays with this installation, so they outlive a restart. */
  key: Buffer;
  /** This server's own loopback origin. */
  origin(): string;
  /** Is this still allowed, and where does it go? Throws when it is not. */
  resolve(claims: McpRelayClaims): Promise<McpRelayTarget>;
}): McpRelay {
  const open = new Map<string, number>();
  const sign = (payload: string): Buffer => createHmac("sha256", options.key).update(`polyth-mcp-relay.1.${payload}`).digest();
  // The grant is part of the address, so a harness is set up anew after a new
  // sign-in, and harnesses that merge equal addresses keep servers apart.
  const pathOf = (claims: McpRelayClaims): string => `${MCP_RELAY_PATH}/${encodeURIComponent(claims.serverId)}/${encodeURIComponent(claims.grantId)}`;
  const claimsOf = (header: string | undefined): McpRelayClaims | undefined => {
    const match = header && header.length <= MAX_TOKEN ? /^Bearer pmr_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(header) : null;
    if (!match || !timingSafeEqual(sign(match[1]!), Buffer.from(match[2]!, "base64url"))) return undefined;
    const values = JSON.parse(Buffer.from(match[1]!, "base64url").toString("utf8")) as string[];
    return Object.fromEntries(FIELDS.flatMap((field, index) => values[index] ? [[field, values[index]]] : [])) as unknown as McpRelayClaims;
  };

  const relay = async (rc: RouteRequest, claims: McpRelayClaims, body: Buffer | undefined): Promise<void> => {
    const ids = body ? requestIds(body) : [];
    /** Said in the protocol's own words: an HTTP 401 would send the harness
     *  looking for a sign-in of its own, which it cannot finish. */
    const explain = (message: string): void => {
      if (rc.res.destroyed || rc.res.headersSent) { rc.res.destroy(); return; }
      const errors = ids.map((id) => ({ jsonrpc: "2.0", id, error: { code: -32001, message } }));
      if (rc.method === "GET") rc.json(405, { error: { code: "unavailable", message } });
      else if (!errors.length) rc.json(202, {});
      else rc.json(200, errors.length === 1 ? errors[0] : errors);
    };

    let target: McpRelayTarget;
    try { target = await options.resolve(claims); }
    catch { explain("This MCP server is no longer available to this chat."); return; }
    const signInAgain = `${target.name} needs a new sign-in. Ask the person to open Settings → MCP in Polyth and sign in again.`;

    const gone = new AbortController();
    rc.res.once("close", () => gone.abort());
    const ask = (access: string): Promise<PinnedHttpStream> => {
      const headers: Record<string, string> = { "user-agent": MCP_USER_AGENT };
      for (const [name, value] of Object.entries(rc.req.headers)) {
        if (typeof value === "string" && (REQUEST_HEADERS.includes(name) || name.startsWith("mcp-param-"))) headers[name] = value;
      }
      for (const [name, value] of Object.entries(target.headers)) headers[name.toLowerCase()] = value;
      headers.authorization = `Bearer ${access}`;
      if (body) headers["content-length"] = String(body.length);
      return openPinnedHttp(target.url, target.addresses, {
        method: rc.method, headers, signal: gone.signal,
        ...(body ? { body } : {}),
        ...(rc.method === "GET" ? {} : { timeoutMs: CALL_IDLE_MS }),
      });
    };
    const drop = (answer: PinnedHttpStream): void => { answer.body.on("error", () => undefined); answer.body.destroy(); };

    let answer: PinnedHttpStream;
    try {
      let access = await target.access();
      answer = await ask(access);
      if (answer.status === 401) {
        // Refused before it ran, so the same request may be sent once more.
        drop(answer);
        access = await target.access(access);
        answer = await ask(access);
        if (answer.status === 401) { drop(answer); target.refused(); explain(signInAgain); return; }
      }
    } catch (error) {
      if (gone.signal.aborted) return;
      const code = signInErrorCode(error);
      explain(code === "sign-in-required" || code === "sign-in-client-rejected" ? signInAgain : `${target.name} did not answer.`);
      return;
    }
    if (answer.status === 403) {
      const challenge = bearerChallenge(answer.headers.get("www-authenticate"));
      if (challenge?.error === "insufficient_scope") {
        drop(answer);
        if (challenge.scope) target.narrow(challenge.scope);
        explain(`${target.name} needs wider access for this. Ask the person to open Settings → MCP in Polyth and sign in again.`);
        return;
      }
    }
    if (answer.status >= 300 && answer.status < 400) { drop(answer); explain(`${target.name} moved to another address.`); return; }

    const headers: Record<string, string> = {};
    for (const name of RESPONSE_HEADERS) {
      const value = answer.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    rc.res.writeHead(answer.status, headers);
    // An event stream may stay silent for hours; its reader waits for these.
    rc.res.flushHeaders();
    answer.body.on("error", () => rc.res.destroy());
    answer.body.pipe(rc.res);
  };

  return {
    transport(claims) {
      const payload = Buffer.from(JSON.stringify(FIELDS.map((field) => claims[field] ?? ""))).toString("base64url");
      return {
        url: new URL(pathOf(claims), options.origin()).toString(),
        authorization: `Bearer pmr_${payload}.${sign(payload).toString("base64url")}`,
      };
    },
    async route(rc) {
      if (!rc.path.startsWith(`${MCP_RELAY_PATH}/`)) return false;
      if (rc.ingress.kind !== "public-http" || rc.ingress.loopback !== true) {
        rc.json(403, { error: { code: "forbidden", message: "the MCP relay is local-only" } });
        return true;
      }
      const header = rc.req.headers.authorization;
      const claims = claimsOf(header);
      if (!claims || rc.path !== pathOf(claims)) {
        rc.json(403, { error: { code: "forbidden", message: "invalid MCP relay token" } });
        return true;
      }
      if (rc.method !== "POST" && rc.method !== "GET" && rc.method !== "DELETE") {
        rc.json(405, { error: { code: "invalid-input", message: "POST, GET or DELETE required" } });
        return true;
      }
      const held = open.get(header!) ?? 0;
      if (held >= MAX_OPEN) {
        rc.json(429, { error: { code: "busy", message: "too many open MCP requests" } });
        return true;
      }
      open.set(header!, held + 1);
      rc.res.once("close", () => {
        const left = (open.get(header!) ?? 1) - 1;
        if (left > 0) open.set(header!, left); else open.delete(header!);
      });
      const body = rc.method === "POST" ? await readBody(rc) : undefined;
      if (body === null) {
        rc.res.setHeader("connection", "close");
        rc.json(413, { error: { code: "payload-too-large", message: "the MCP request is too large" } });
        return true;
      }
      // Returns once the answer is flowing: an event stream must not count as
      // a request the server waits for when it shuts down.
      await relay(rc, claims, body);
      return true;
    },
  };
}
