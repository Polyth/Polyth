import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import type { RequestIngress } from "@polyth/contracts";
import { createAuthService } from "../src/auth.ts";
import { createHttpHandler } from "../src/http.ts";
import { watchClaimRoutes } from "../src/routes/watchClaim.ts";
import { testTenancy } from "./support/spaces.ts";

const tenancy = await testTenancy();
const TOKEN = `pwc_${"A".repeat(43)}`;
const SECURE: RequestIngress = { kind: "public-http", listenerId: "public", loopback: false, secure: true, proxied: true };

async function rig(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-watch-claim-"));
  const webDist = join(dir, "dist");
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, "index.html"), "<html>shell</html>");
  const claims: Array<{ code: string; label: string }> = [];
  const released: string[] = [];
  const auth = {
    ...createAuthService({ file: join(dir, "auth.json"), envPassword: "a long enough password" }),
    claimCompanion(input: { code: string; label: string }) {
      claims.push(input);
      return input.code === "12345678" ? TOKEN : null;
    },
    releaseCompanion(token: string) { released.push(token); },
  };
  const handler = createHttpHandler({
    spaces: tenancy.gateway, runtimes: {} as never, capabilities: () => [], webDist, version: "test", auth,
    remotePolicies: () => [], routes: [watchClaimRoutes(auth)],
  });
  let ingress: RequestIngress = SECURE;
  const server = createServer((req, res) => { void handler(req, res, ingress); });
  server.listen(0);
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  t.after(async () => { server.close(); await once(server, "close"); rmSync(dir, { recursive: true, force: true }); });
  const post = (body: string, headers: Record<string, string> = {}, path = "/api/watch-claim", method = "POST") =>
    new Promise<{ status: number; body: Record<string, unknown>; headers: Record<string, unknown> }>((resolve, reject) => {
      const req = httpRequest({ hostname: "127.0.0.1", port, path, method, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers } }, (res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || "{}"), headers: res.headers }));
      });
      req.on("error", reject);
      req.end(body);
    });
  return { claims, released, post, via: (next: RequestIngress) => { ingress = next; } };
}

test("a watch nobody signed in on trades its code for a token", async (t) => {
  const r = await rig(t);
  const answer = await r.post(JSON.stringify({ code: "1234 5678", name: "Watch" }));
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { token: TOKEN });
  assert.equal(answer.headers["cache-control"], "no-store");
  assert.deepEqual(r.claims, [{ code: "12345678", label: "Watch" }]);
  // Only this one path opened: the rest of the API still wants a credential.
  assert.equal((await r.post("{}", {}, "/api/sessions")).status, 401);
  assert.equal((await r.post("", {}, "/api/watch-claim", "GET")).status, 404);
});

test("a wrong code, a missing one and a long body are refused", async (t) => {
  const r = await rig(t);
  const wrong = await r.post(JSON.stringify({ code: "00000000" }));
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error, "code-refused");
  assert.equal((await r.post(JSON.stringify({ code: 12345678 }))).status, 403);
  const before = r.claims.length;
  assert.equal((await r.post(JSON.stringify({ code: "12345678", name: "x".repeat(17_000) }))).status, 413);
  assert.equal(r.claims.length, before);
});

test("the token leaves only over TLS or on this computer, and never to a web page or a paired phone", async (t) => {
  const r = await rig(t);
  const body = JSON.stringify({ code: "12345678" });
  r.via({ kind: "public-http", listenerId: "public", loopback: false, secure: false });
  assert.equal((await r.post(body)).status, 403);
  r.via(SECURE);
  assert.equal((await r.post(body, { origin: "https://evil.example" })).status, 403);
  assert.equal((await r.post(body, { "sec-fetch-site": "same-origin" })).status, 403);
  r.via({ kind: "polyth-link", connectionId: "c1", transport: "direct" });
  assert.equal((await r.post(body)).status, 403);
  assert.deepEqual(r.claims, []);
  r.via({ kind: "public-http", listenerId: "public", loopback: true, secure: false });
  assert.equal((await r.post(body)).status, 200);
});

test("a watch gives its token up, under the same conditions and without learning whether it was good", async (t) => {
  const r = await rig(t);
  const drop = (body: unknown, headers: Record<string, string> = {}) => r.post(JSON.stringify(body), headers, "/api/watch-claim", "DELETE");
  assert.deepEqual((await drop({ token: TOKEN })).body, { ok: true });
  assert.deepEqual((await drop({ token: "pwc_unknown" })).body, { ok: true });
  assert.deepEqual((await drop({})).body, { ok: true });
  assert.deepEqual(r.released, [TOKEN, "pwc_unknown"]);
  assert.equal((await drop({ token: TOKEN }, { origin: "https://evil.example" })).status, 403);
  r.via({ kind: "public-http", listenerId: "public", loopback: false, secure: false });
  assert.equal((await drop({ token: TOKEN })).status, 403);
  assert.equal(r.released.length, 2);
});
