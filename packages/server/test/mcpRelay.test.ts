// The loopback address a harness gets for a signed-in MCP server: what passes
// through it, what stays behind, and when it stops answering.
import test from "node:test";
import assert from "node:assert/strict";
import { createMcpRelay, mcpRelayKey, type McpRelayTarget } from "../src/mcpRelay.ts";
import { http, serve, signInHost } from "./support/signInHost.ts";

const rpc = (method: string, params: Record<string, unknown> = {}, id = 7): string => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const settled = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 300 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check());
};

/** A signed-in Space server, and how a harness in `prj_one` was told to reach it. */
async function signedIn(t: test.TestContext) {
  const host = await signInHost(t);
  const row = await host.mcp.create(host.admin, { name: "tracker", transport: http(host.service.url, ["X-Team"]), secrets: { "X-Team": "blue" } });
  await host.signIn(row.id);
  const given = () => {
    const snapshot = host.mcp.projection(host.f.system(), "prj_one");
    const transport = snapshot.servers.find((server) => server.id === row.id)!.transport;
    assert.equal(transport.kind, "http");
    return { url: (transport as { url: string }).url, authorization: snapshot.secretsFor(row.id).Authorization! };
  };
  const call = (body: string, at = given(), headers: Record<string, string> = {}): Promise<Response> => fetch(at.url, {
    method: "POST", body,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: at.authorization, ...headers },
  });
  return { ...host, row, given, call };
}

test("a harness reaches the server through the relay and never holds the access", async (t) => {
  const { service, given, call } = await signedIn(t);
  const at = given();
  assert.match(at.url, /^http:\/\/127\.0\.0\.1:\d+\/internal\/mcp\//);
  service.seen.length = 0;

  const answer = await call(rpc("initialize"), at, { cookie: "polyth=session", "mcp-protocol-version": "2025-06-18", "x-forwarded-for": "10.0.0.1" });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("mcp-session-id"), "session-1");
  assert.equal(((await answer.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name, "test");
  const sent = service.seen[0]!.headers;
  assert.equal(sent.authorization, `Bearer ${service.given[0]!.access}`);
  assert.equal(sent["x-team"], "blue", "the server's own headers go along");
  assert.equal(sent["mcp-protocol-version"], "2025-06-18");
  assert.deepEqual([sent.cookie, sent["x-forwarded-for"]], [undefined, undefined]);
  assert.doesNotMatch(at.authorization + at.url, new RegExp(service.given[0]!.access));
  assert.equal((await call(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), at)).status, 202);
});

test("access that ended is renewed under the running harness, whose address stays the same", async (t) => {
  const { service, given, call, mcp, admin, row, signIn } = await signedIn(t);
  const at = given();
  service.expire();
  const answers = await Promise.all([1, 2, 3].map((id) => call(rpc("tools/call", { name: "whoami" }, id), at)));
  for (const answer of answers) assert.match(await answer.text(), /test account/);
  assert.equal(service.refreshes(), 1);
  assert.deepEqual(given(), at, "a renewal never sets a harness up anew");

  // Nothing helps any more: the harness hears it in the protocol's words,
  // since an HTTP 401 would start a sign-in it cannot finish.
  service.end();
  const over = await call(rpc("tools/call", { name: "whoami" }, 9), at);
  assert.equal(over.status, 200);
  const said = await over.json() as { id: number; error: { message: string } };
  assert.equal(said.id, 9);
  assert.match(said.error.message, /tracker needs a new sign-in.*Settings → MCP/);
  assert.equal(mcp.list(admin)[0]!.signIn?.state, "renew");

  await signIn(row.id);
  assert.notEqual(given().url, at.url, "a new sign-in is a new address, so the harness starts over with it");
  assert.match(await (await call(rpc("tools/call", { name: "whoami" }, 1))).text(), /test account/);
  assert.match(await (await call(rpc("tools/call", { name: "whoami" }, 1), at)).text(), /no longer available/);
});

test("fresh access that is refused too asks the person; a service that is away does not", async (t) => {
  const { service, call, mcp, admin } = await signedIn(t);
  service.settings.tokensDown = true;
  service.expire();
  assert.match(await (await call(rpc("tools/list"))).text(), /tracker did not answer/);
  assert.equal(mcp.list(admin)[0]!.signIn?.state, "active");
  service.settings.tokensDown = false;
  service.settings.refuseAll = true;
  service.seen.length = 0;
  assert.match(await (await call(rpc("tools/list"))).text(), /needs a new sign-in/);
  assert.equal(service.requests("/mcp").length, 2, "one renewal, one more try, and no third");
  assert.equal(mcp.list(admin)[0]!.signIn?.state, "renew");
});

test("a tool that needs wider access says so, and the next sign-in asks for it", async (t) => {
  const { service, call, mcp, admin, row, open, signIn } = await signedIn(t);
  assert.match(await (await call(rpc("tools/call", { name: "admin" }))).text(), /needs wider access/);
  assert.match(await (await call(rpc("tools/call", { name: "whoami" }))).text(), /test account/, "the rest keeps working");
  assert.equal(mcp.list(admin)[0]!.signIn?.state, "wider");
  assert.equal(new URL(open(await mcp.signIn(admin, row.id, {})).url).searchParams.get("scope"), "read admin");
  await signIn(row.id);
  assert.match(await (await call(rpc("tools/call", { name: "admin" }))).text(), /test account/);
  assert.equal(mcp.list(admin)[0]!.signIn?.state, "active");
  assert.equal(service.refreshes(), 0);
});

test("an event stream flows while it is open and ends with its reader", async (t) => {
  const { service, given } = await signedIn(t);
  const at = given();
  const reader = new AbortController();
  const stream = await fetch(at.url, { headers: { accept: "text/event-stream", authorization: at.authorization }, signal: reader.signal });
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  const chunks = stream.body!.getReader();
  const text = async () => new TextDecoder().decode((await chunks.read()).value);
  assert.match(await text(), /notifications\/first/);
  for (const open of service.streams) open.write(`data: {"jsonrpc":"2.0","method":"notifications/second"}\n\n`);
  assert.match(await text(), /notifications\/second/);
  reader.abort();
  await settled(() => service.closedStreams() === 1);
});

test("the relay refuses a made-up bearer, another server's path, a large body and everybody off this machine", async (t) => {
  const { f, relay, given, call, mcp, admin, row, service } = await signedIn(t);
  const at = given();
  const [payload, mac] = at.authorization.slice("Bearer pmr_".length).split(".") as [string, string];
  const other = Buffer.from(JSON.stringify(["spc_work", row.id, "grant"])).toString("base64url");
  for (const authorization of ["", "Bearer x", `Bearer pmr_${other}.${mac}`, `Bearer pmr_${payload}.${"A".repeat(43)}`]) {
    assert.equal((await call(rpc("tools/list"), { ...at, authorization })).status, 403);
  }
  assert.equal((await call(rpc("tools/list"), { ...at, url: at.url.replace(row.id, "other") })).status, 403);
  assert.equal((await call(rpc("x", { pad: "x".repeat(4 * 1024 * 1024) }))).status, 413);

  const away = await serve(t, relay.route, { loopback: false });
  assert.equal((await call(rpc("tools/list"), { ...at, url: `${away}${new URL(at.url).pathname}` })).status, 403);

  // What the bearer names is asked about every time, not only at launch.
  service.seen.length = 0;
  const current = mcp.list(admin)[0]!;
  await mcp.update(admin, row.id, { enabled: false }, current.revision);
  assert.match(await (await call(rpc("tools/list"), at)).text(), /no longer available/);
  await mcp.update(admin, row.id, { enabled: true }, current.revision + 1);
  await mcp.signOut(admin, row.id);
  assert.match(await (await call(rpc("tools/list"), at)).text(), /no longer available/);
  assert.equal(service.requests("/mcp").length, 0);
  assert.equal(mcp.projection(f.system(), "prj_one").servers[0]!.transport.kind === "http"
    && (mcp.projection(f.system(), "prj_one").servers[0]!.transport as { url: string }).url, service.url, "signed out, a harness gets the plain address again");
});

test("one chat cannot hold the relay's connections without limit, and the key outlives a restart", async (t) => {
  const { dataDir } = await signInHost(t);
  const key = mcpRelayKey(dataDir);
  assert.deepEqual(mcpRelayKey(dataDir), key);
  const waiting: Array<() => void> = [];
  const relay = createMcpRelay({
    key, origin: () => origin,
    resolve: () => new Promise<McpRelayTarget>((_resolve, reject) => { waiting.push(() => reject(new Error("gone"))); }),
  });
  const origin = await serve(t, relay.route);
  const at = relay.transport({ spaceId: "spc_home", serverId: "one", grantId: "g" });
  const ask = () => fetch(at.url, { method: "POST", body: rpc("tools/list"), headers: { authorization: at.authorization } });
  const held = Array.from({ length: 64 }, ask);
  await settled(() => waiting.length === 64);
  assert.equal((await ask()).status, 429);
  for (const end of waiting.splice(0)) end();
  for (const answer of await Promise.all(held)) assert.match(await answer.text(), /no longer available/);
  const again = ask();
  await settled(() => waiting.length === 1);
  waiting[0]!();
  assert.equal((await again).status, 200);
});
