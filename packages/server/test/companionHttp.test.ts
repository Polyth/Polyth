import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { REMOTE_CAPABILITY, REMOTE_CAPABILITY_VALUES, type AuthPrincipal, type RemoteAccessPolicy } from "@polyth/contracts";
import { createAuthService } from "../src/auth.ts";
import { createHttpHandler } from "../src/http.ts";
import { testTenancy } from "./support/spaces.ts";

const tenancy = await testTenancy();

// A companion principal that, by mistake or by a widened grant list, holds
// every capability: the route owner, not its grants, decides what it reaches.
const companion = {
  kind: "access-token", tokenId: "companion:dev:tag", tokenKind: "companion",
  grants: REMOTE_CAPABILITY_VALUES.filter((grant) => grant !== REMOTE_CAPABILITY.deviceFullAccess),
  userId: tenancy.defaultContext.userId,
} as AuthPrincipal;

const WATCH: RemoteAccessPolicy = {
  routeScopes: ["watch"],
  http: [{ methods: ["GET"], path: "/api/watch/overview", capability: REMOTE_CAPABILITY.coreSessionsRead, mutation: false }],
};
const FILES: RemoteAccessPolicy = {
  routeScopes: ["files"],
  http: [{ methods: ["GET"], path: "/api/files/list", capability: REMOTE_CAPABILITY.filesRead, mutation: false }],
};

function get(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    httpRequest({ hostname: "127.0.0.1", port, path }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); })
      .on("error", reject).end();
  });
}

test("a companion principal reaches the watch package's routes and nothing its grants would otherwise open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-companion-http-"));
  const webDist = join(dir, "dist");
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, "index.html"), "<html>shell</html>");
  const base = createAuthService({ file: join(dir, "auth.json") });
  const auth = { ...base, resolve: () => ({ principal: companion, authenticated: true }), gate: () => null };
  const reached: string[] = [];
  const handler = createHttpHandler({
    spaces: tenancy.gateway, runtimes: {} as never, capabilities: () => [], webDist, version: "test", auth,
    remotePolicies: () => [{ owner: "watch", policy: WATCH }, { owner: "files", policy: FILES }],
    routes: [async (request) => {
      if (request.path === "/api/watch/overview" || request.path === "/api/files/list") {
        reached.push(request.path);
        request.json(200, { ok: true });
        return true;
      }
      return false;
    }],
  });
  const server = createServer((req, res) => {
    void handler(req, res, { kind: "public-http", listenerId: "public", loopback: false, secure: true, proxied: true });
  });
  server.listen(0);
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  try {
    assert.equal(await get(port, "/api/watch/overview"), 200);
    assert.equal(await get(port, "/api/files/list"), 403);
    assert.equal(await get(port, "/api/projects"), 403);
    assert.equal(await get(port, "/api/health"), 403);
    assert.deepEqual(reached, ["/api/watch/overview"]);
  } finally {
    server.close();
    await once(server, "close");
  }
});
