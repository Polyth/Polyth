// An MCP server on loopback that lets nobody in without signing in, together
// with the OAuth service it names. Real HTTP both ways: what Polyth sends is
// what a service would get.
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

export interface SeenRequest { method: string; path: string; headers: IncomingMessage["headers"]; body: string }

interface Access { access: string; refresh: string; scope: string; alive: boolean; usable: boolean }

/** What the service does; change a field at any time. */
export interface ServiceSettings {
  resourceMetadata: boolean;
  /** Replaces fields of the two metadata documents; undefined removes one. */
  resourceDocument: Record<string, unknown>;
  serviceDocument: Record<string, unknown>;
  serviceMetadataPath: string;
  registration: boolean;
  expiresIn: number;
  refresh: boolean;
  /** The token endpoint is down. */
  tokensDown: boolean;
  /** Every access is refused, a fresh one too. */
  refuseAll: boolean;
}

export async function signInMcpServer(t: TestContext) {
  const settings: ServiceSettings = {
    resourceMetadata: true, resourceDocument: {}, serviceDocument: {}, serviceMetadataPath: "/.well-known/oauth-authorization-server",
    registration: true, expiresIn: 3_600, refresh: true, tokensDown: false, refuseAll: false,
  };
  const seen: SeenRequest[] = [];
  const clients = new Map<string, { redirect: string; secret?: string }>();
  const codes = new Map<string, { client: string; redirect: string; challenge: string; scope: string }>();
  const given: Access[] = [];
  const streams = new Set<ServerResponse>();
  let closedStreams = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", origin);
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method ?? "", path: url.pathname, headers: req.headers, body });
      const json = (status: number, value: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(value));
      };
      if (url.pathname === "/mcp") return mcp(req, res, body, json);
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp" && settings.resourceMetadata) {
        return json(200, { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["read", "admin"], ...settings.resourceDocument });
      }
      if (url.pathname === settings.serviceMetadataPath) {
        return json(200, {
          issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, revocation_endpoint: `${origin}/revoke`,
          ...(settings.registration ? { registration_endpoint: `${origin}/register` } : {}),
          code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
          ...settings.serviceDocument,
        });
      }
      if (url.pathname === "/register" && settings.registration) {
        const id = `client-${clients.size + 1}`;
        clients.set(id, { redirect: (JSON.parse(body) as { redirect_uris: string[] }).redirect_uris[0]! });
        return json(201, { client_id: id, ...JSON.parse(body) as object });
      }
      if (url.pathname === "/authorize") {
        const client = clients.get(url.searchParams.get("client_id") ?? "");
        const redirect = url.searchParams.get("redirect_uri") ?? "";
        if (!client || client.redirect !== redirect) return json(400, { error: "invalid_client" });
        const back = new URL(redirect);
        back.searchParams.set("state", url.searchParams.get("state") ?? "");
        if (url.searchParams.get("answer") === "deny") back.searchParams.set("error", "access_denied");
        else {
          const code = randomUUID();
          codes.set(code, {
            client: url.searchParams.get("client_id")!, redirect,
            challenge: url.searchParams.get("code_challenge") ?? "", scope: url.searchParams.get("scope") ?? "",
          });
          back.searchParams.set("code", code);
        }
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (url.pathname === "/token") return token(new URLSearchParams(body), json);
      if (url.pathname === "/revoke") {
        const revoked = new URLSearchParams(body).get("token");
        for (const entry of given) if (entry.access === revoked || entry.refresh === revoked) { entry.alive = false; entry.usable = false; }
        return json(200, {});
      }
      json(404, { error: "not_found" });
    });
  });

  const token = (form: URLSearchParams, json: (status: number, value: unknown) => void): void => {
    if (settings.tokensDown) return json(503, { error: "temporarily_unavailable" });
    const client = clients.get(form.get("client_id") ?? "");
    if (!client || (client.secret ?? null) !== form.get("client_secret")) return json(401, { error: "invalid_client" });
    let scope = "";
    if (form.get("grant_type") === "authorization_code") {
      const code = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!code || code.client !== form.get("client_id") || code.redirect !== form.get("redirect_uri") || code.challenge !== challenge) return json(400, { error: "invalid_grant" });
      scope = code.scope;
    } else {
      // A refresh token works once. A second use ends the access altogether.
      const used = given.find((entry) => entry.refresh === form.get("refresh_token"));
      if (!used?.alive) { for (const entry of given) entry.usable = entry.alive = false; return json(400, { error: "invalid_grant" }); }
      used.alive = false;
      scope = used.scope;
    }
    const entry: Access = { access: `access-${given.length + 1}-${randomUUID()}`, refresh: `refresh-${given.length + 1}-${randomUUID()}`, scope, alive: true, usable: true };
    given.push(entry);
    json(200, {
      access_token: entry.access, token_type: "Bearer", expires_in: settings.expiresIn, scope,
      ...(settings.refresh ? { refresh_token: entry.refresh } : {}),
    });
  };

  const mcp = (req: IncomingMessage, res: ServerResponse, body: string, json: (status: number, value: unknown, headers?: Record<string, string>) => void): void => {
    const held = given.find((entry) => `Bearer ${entry.access}` === req.headers.authorization);
    if (settings.refuseAll || !held?.usable) {
      return json(401, { error: "unauthorized" }, {
        "www-authenticate": `Bearer realm="test", ${settings.resourceMetadata ? `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", ` : ""}scope="read"`,
      });
    }
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: {"jsonrpc":"2.0","method":"notifications/first"}\n\n`);
      streams.add(res);
      res.on("close", () => { streams.delete(res); closedStreams += 1; });
      return;
    }
    if (req.method === "DELETE") return json(200, {});
    const message = JSON.parse(body) as { id?: number; method: string; params?: { name?: string; arguments?: unknown } };
    if (message.id === undefined) { res.writeHead(202); res.end(); return; }
    const answer = (result: unknown): void => json(200, { jsonrpc: "2.0", id: message.id, result }, { "mcp-session-id": "session-1" });
    if (message.method === "initialize") return answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } });
    if (message.method === "tools/list") return answer({ tools: [{ name: "whoami", description: "Names the account", inputSchema: { type: "object" } }] });
    if (message.method !== "tools/call") return json(200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
    if (message.params?.name === "admin" && !held.scope.split(" ").includes("admin")) {
      return json(403, { error: "forbidden" }, { "www-authenticate": `Bearer error="insufficient_scope", scope="admin"` });
    }
    answer({ content: [{ type: "text", text: "test account" }] });
  };

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));

  return {
    origin, url: `${origin}/mcp`, settings, seen, clients, given, streams,
    closedStreams: () => closedStreams,
    requests: (path: string) => seen.filter((request) => request.path === path),
    refreshes: () => seen.filter((request) => request.path === "/token" && request.body.includes("grant_type=refresh_token")).length,
    /** Access given so far stops working; renewing it still does. */
    expire: () => { for (const entry of given) entry.usable = false; },
    /** The service ends the sign-in itself. */
    end: () => { for (const entry of given) entry.usable = entry.alive = false; },
    /** What the person's browser does with the sign-in address: where it ends up. */
    async answer(address: string, answer: "allow" | "deny" = "allow"): Promise<URL> {
      const response = await fetch(`${address}&answer=${answer}`, { redirect: "manual" });
      const location = response.headers.get("location");
      if (!location) throw new Error(`the service refused the sign-in page: ${response.status} ${await response.text()}`);
      return new URL(location);
    },
  };
}
