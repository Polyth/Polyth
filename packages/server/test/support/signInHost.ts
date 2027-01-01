// The MCP service as the server wires it: real checks, real sign-ins and the
// relay on its own loopback listener.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { McpTransport, RouteHandler, RouteRequest, SpaceContext } from "@polyth/contracts";
import type { McpSignInStartDto } from "@polyth/contracts/capability-installations";
import { createMcpConfigService, PERSONAL_MCP_PACKAGE } from "../../src/mcp.ts";
import { createMcpRelay } from "../../src/mcpRelay.ts";
import { createPeopleStore } from "../../src/people.ts";
import { privateSessionOwner } from "../../src/sessionSharing.ts";
import { sharingFixture } from "./sharingFixture.ts";
import { signInMcpServer } from "./signInMcpServer.ts";

export const http = (url: string, headersSecretRefs: string[] = []): McpTransport => ({ kind: "http", url, headersSecretRefs });

/** One route on a real listener. `space` is what the gateway would resolve. */
export async function serve(t: TestContext, route: RouteHandler, options: { loopback?: boolean; space?: () => SpaceContext } = {}): Promise<string> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (status: number, value: unknown): void => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    void route({
      req, res, url, path: url.pathname, method: req.method ?? "GET", json,
      ingress: { kind: "public-http", loopback: options.loopback ?? true, secure: false },
      get space() {
        if (!options.space) throw Object.assign(new Error("authentication required"), { code: "unauthorized" });
        return options.space();
      },
      async body() {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      },
    } as unknown as RouteRequest).then((handled) => { if (!handled) json(404, { error: "not-found" }); }, (error: Error) => json(500, { error: error.message }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function signInHost(t: TestContext) {
  const f = sharingFixture(t);
  const dataDir = mkdtempSync(join(tmpdir(), "polyth-mcp-sign-in-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  for (const spaceId of ["spc_home", "spc_work"]) mkdirSync(f.ctx("usr_owner", spaceId).storageDir, { recursive: true });
  const people = createPeopleStore({
    dataDir,
    spaceRoot: (spaceId) => f.ctx("usr_owner", spaceId).storageDir,
    isMember: (userId, spaceId) => !!f.security.control.get(
      "SELECT 1 FROM space_memberships WHERE space_id=? AND principal_id=? AND state='active'", spaceId, userId,
    ),
  });
  const service = await signInMcpServer(t);
  const changed: Array<string | undefined> = [];
  let live: (space: SpaceContext) => SpaceContext = (space) => space;
  let relayOrigin = "";
  const mcp = createMcpConfigService({
    dataDir,
    deployment: "server-trusted",
    assertProject(space, projectId) {
      if ({ prj_one: "spc_home", prj_work: "spc_work" }[projectId] !== space.spaceId) throw Object.assign(new Error("project not found"), { code: "not-found" });
    },
    projectForProbe: async () => ({ path: dataDir }),
    onChanged: (_space, projectId) => { changed.push(projectId); },
    people: () => people.forPackage(PERSONAL_MCP_PACKAGE),
    privateOwner: privateSessionOwner,
    signInOrigin: () => "https://polyth.example",
    liveSpace: (space) => live(space),
    relay: () => relay,
  });
  const relay = createMcpRelay({
    key: randomBytes(32), origin: () => relayOrigin,
    resolve: (claims) => mcp.relayTarget(f.system(claims.spaceId), claims),
  });
  relayOrigin = await serve(t, relay.route);

  const open = (start: McpSignInStartDto): Extract<McpSignInStartDto, { state: "open" }> => {
    if (start.state !== "open") throw new Error(`expected a sign-in page, got ${start.state}`);
    return start;
  };
  const admin = f.ctx("usr_admin");
  return {
    f, mcp, relay, service, dataDir, changed, admin, open,
    /** What the Space resolver answers when a sign-in finishes. */
    whenFinishing(resolve: (space: SpaceContext) => SpaceContext) { live = resolve; },
    /** Sign in all the way, as `space` (an admin by default). */
    async signIn(id: string, options: { space?: SpaceContext; projectId?: string; personal?: boolean } = {}) {
      const space = options.space ?? admin;
      const start = open(await (options.personal ? mcp.signInPersonal(space, id, {}) : mcp.signIn(space, id, {}, options.projectId)));
      const result = await mcp.signInCallback(space.userId, (await service.answer(start.url)).search, false);
      if (result.state !== "done") throw new Error(`the sign-in ended as ${result.state}: ${result.message}`);
      return start;
    },
  };
}
