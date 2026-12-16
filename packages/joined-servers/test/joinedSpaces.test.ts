import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { AuthPrincipal, RequestIngress, RouteRequest } from "@polyth/contracts";
import { isJoinedSpaceId } from "@polyth/plugins";
import { createJoinedSpaces, FORWARD_BODY_LIMIT, type JoinedSpaces } from "../src/joinedSpaces.ts";
import { joinedRoutes } from "../src/joinedRoutes.ts";
import { fakeTransport, FAKE_COOKIE, type FakeTransport } from "./fakeTransport.ts";

const HOST_ID = "abcd0000000000000000000000001234";
const MAYA = "usr_maya";
const NOOR = "usr_noor";

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

const pause = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms));

const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};

interface Seen { method: string; path: string; headers: IncomingHttpHeaders; space: string; body: string }

/** The other Polyth server, as far as a paired device can tell. */
async function remoteServer(t: TestContext, spaceIds: string[] = ["spc_one", "spc_two"], decorate: (index: number) => Record<string, unknown> = () => ({})) {
  const state = { active: spaceIds[0]!, viewOnly: false, activateDelayMs: 0, seen: [] as Seen[] };
  const sockets = new Set<Duplex>();
  const spaceOf = (req: IncomingMessage): string => String(req.headers["x-polyth-space"] ?? state.active);
  const spacesState = (activeSpaceId: string) => ({
    user: { id: "usr_there" },
    spaces: spaceIds.map((id, index) => ({ id, name: `Space ${index + 1}`, color: "#123456", role: "member", memberCount: 2 + index, ...decorate(index) })),
    activeSpaceId,
    deployment: "personal",
    canCreate: false,
  });
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const space = spaceOf(req);
      state.seen.push({ method: req.method!, path: req.url!, headers: req.headers, space, body });
      const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(value));
      };
      if (!spaceIds.includes(space)) return json(404, { error: "not-found" });
      const activate = req.url!.match(/^\/api\/spaces\/([^/]+)\/activate$/);
      if (activate) {
        if (state.viewOnly) return json(403, { error: "forbidden" });
        setTimeout(() => {
          state.active = activate[1]!;
          json(200, spacesState(state.active));
        }, state.activateDelayMs);
        return;
      }
      if (req.url === "/api/spaces") return json(200, spacesState(space));
      if (req.url === "/api/package-assets/evil.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
        res.end("document.title = 'ran here'");
        return;
      }
      json(201, { space, body }, {
        "set-cookie": "remote_session=remote-secret; Path=/",
        "clear-site-data": "\"*\"",
        etag: "\"v1\"",
      });
    });
  });
  const upgrades: string[] = [];
  const upgradeHeaders: IncomingHttpHeaders[] = [];
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    upgrades.push(spaceOf(req));
    upgradeHeaders.push(req.headers);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSet-Cookie: remote_session=remote-secret\r\n\r\nhello from ${spaceOf(req)};`);
    socket.on("data", (chunk) => socket.write(`echo ${chunk.toString()};`));
  });
  const port = await listen(server);
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close();
  });
  return { port, state, upgrades, upgradeHeaders };
}

const ticket = (value: Record<string, unknown>): string =>
  `fake:${Buffer.from(JSON.stringify({ id: HOST_ID, label: "Studio", ...value })).toString("base64url")}`;

const rootFor = (t: TestContext): string => {
  const root = mkdtempSync(join(tmpdir(), "polyth-joined-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

/** The same transport state across a restart on the same root, as a Link client's disk is. */
const fakes = new Map<string, FakeTransport>();
const fakeFor = (root: string): FakeTransport => {
  let fake = fakes.get(root);
  if (!fake) fakes.set(root, fake = fakeTransport({ serverName: "Home server" }));
  return fake;
};

function manager(t: TestContext, root: string, timing: Record<string, number> = {}): JoinedSpaces {
  const joined = createJoinedSpaces({
    rootDir: () => join(root, "joined"),
    deviceLabel: () => "Home server",
    timing: { statusMs: 30, retryMinMs: 30, retryMaxMs: 200, ...timing },
  });
  const fake = fakeFor(root);
  joined.transports.contribute(fake);
  joined.start();
  t.after(async () => { await joined.stop(); fake.stop(); });
  return joined;
}

const userDir = (root: string, userId: string): string =>
  join(root, "joined", createHash("sha256").update(userId).digest("hex").slice(0, 32));

async function pair(joined: JoinedSpaces, userId: string, value: Record<string, unknown>) {
  const { attemptId } = await joined.begin(userId, ticket(value));
  return joined.confirm(userId, attemptId);
}

/** This server's own HTTP front, handing everything to the service. */
async function front(t: TestContext, joined: JoinedSpaces) {
  const server = createServer((req, res) => {
    const [, userId, spaceId, ...rest] = req.url!.split("/");
    void joined.service.forwardHttp(userId!, spaceId!, { method: req.method!, path: `/${rest.join("/")}`, req, res });
  });
  server.on("upgrade", (req, socket, head) => {
    const [, userId, spaceId, ...rest] = req.url!.split("/");
    void joined.service.forwardUpgrade(userId!, spaceId!, { path: `/${rest.join("/")}`, req, socket, head });
  });
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const call = (userId: string, spaceId: string, path: string, init: {
    method?: string; headers?: Record<string, string>; chunks?: string[];
  } = {}) => new Promise<{ status: number; headers: IncomingHttpHeaders; body: any }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: `/${userId}/${spaceId}${path}`, method: init.method ?? "GET", headers: init.headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: body ? (() => { try { return JSON.parse(body); } catch { return body; } })() : null }));
    });
    req.on("error", reject);
    for (const chunk of init.chunks ?? []) req.write(chunk);
    req.end();
  });

  const upgrade = (userId: string, spaceId: string) => {
    const socket = connect(port, "127.0.0.1");
    t.after(() => socket.destroy());
    let received = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { received += chunk; });
    socket.on("error", () => {});
    socket.write(`GET /${userId}/${spaceId}/ws HTTP/1.1\r\nHost: here.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nCookie: here=mine\r\nAuthorization: Bearer mine\r\nOrigin: https://here.example\r\nX-Forwarded-For: 203.0.113.9\r\n\r\n`);
    return { socket, received: () => received };
  };
  return { port, call, upgrade };
}

test("pairing lists the other server's Spaces under derived ids", async (t) => {
  const remote = await remoteServer(t);
  const root = rootFor(t);
  const joined = manager(t, root);

  const parsed = await joined.parse(MAYA, ticket({ port: remote.port }));
  assert.deepEqual(parsed, { hostLabel: "Studio" });
  const begun = await joined.begin(MAYA, ticket({ port: remote.port }));
  assert.equal(begun.step, "confirm");
  assert.equal(begun.transport, "fake");
  assert.deepEqual(begun.detail, { words: "amber river stone", fingerprint: "abcd…1234", invitation: "0" });
  assert.equal((await joined.begin(MAYA, ticket({ port: remote.port, invitation: true }))).detail.invitation, "1", "an invitation has nobody to compare words with");
  assert.equal(JSON.stringify(begun).includes("fake:"), false);
  const { server, spaces } = await joined.confirm(MAYA, begun.attemptId);

  assert.deepEqual(server, { connectionId: HOST_ID, label: "Studio", fingerprint: "abcd…1234", online: true });
  const expected = `rmt_${createHash("sha256").update(`${MAYA}\0${HOST_ID}\0spc_two`).digest("hex").slice(0, 24)}`;
  assert.equal(spaces[1]!.id, expected);
  assert.ok(spaces.every((space) => isJoinedSpaceId(space.id)));
  assert.deepEqual(spaces[1], {
    id: expected, name: "Space 2", displayName: "Space 2", color: "#123456", role: "member", memberCount: 3,
    serverLabel: "Studio", connectionId: HOST_ID, online: true, remoteUserId: "usr_there",
  });
  assert.deepEqual(joined.service.list(MAYA), spaces);
  assert.deepEqual(joined.service.get(MAYA, expected), spaces[1]);

  const dir = userDir(root, MAYA);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "account.json")).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, "joined")).mode & 0o777, 0o700);
  assert.ok(fakeFor(root).calls.includes("begin:Home server"), "the other server is told this device's label");
  const saved = JSON.parse(readFileSync(join(dir, "account.json"), "utf8"));
  assert.deepEqual(saved.connections.map((entry: { transport: string }) => entry.transport), ["fake"]);
});

test("another person sees nothing and cannot use the first person's attempt or ids", async (t) => {
  const remote = await remoteServer(t);
  const joined = manager(t, rootFor(t));
  const [space] = (await pair(joined, MAYA, { port: remote.port })).spaces;
  const pending = await joined.begin(MAYA, ticket({ port: remote.port, id: `ffff${HOST_ID.slice(4)}` }));
  const web = await front(t, joined);

  assert.deepEqual(joined.overview(NOOR), { servers: [], spaces: [] });
  assert.deepEqual(joined.service.list(NOOR), []);
  assert.equal(joined.service.get(NOOR, space!.id), undefined);
  await assert.rejects(joined.confirm(NOOR, pending.attemptId), { status: 404 });
  await assert.rejects(joined.cancel(NOOR, pending.attemptId), { status: 404 });
  await assert.rejects(joined.rename(NOOR, HOST_ID, "mine"), { status: 404 });
  await assert.rejects(joined.remove(NOOR, HOST_ID), { status: 404 });
  // Even with a client of their own, Noor's lookups never reach Maya's.
  await joined.begin(NOOR, ticket({ port: remote.port }));
  await assert.rejects(joined.confirm(NOOR, pending.attemptId), { status: 404 });
  const before = remote.state.seen.length;
  assert.equal((await web.call(NOOR, space!.id, "/api/echo")).status, 404);
  const foreign = web.upgrade(NOOR, space!.id);
  await until(() => foreign.received().startsWith("HTTP/1.1 404"), "the refused upgrade");
  assert.equal(remote.state.seen.length, before);

  await joined.cancel(MAYA, pending.attemptId);
  await assert.rejects(joined.confirm(MAYA, pending.attemptId), { status: 404 });
});

test("forwarded requests carry only the proxy session and the remote Space", async (t) => {
  const remote = await remoteServer(t);
  const root = rootFor(t);
  const joined = manager(t, root);
  const { spaces } = await pair(joined, MAYA, { port: remote.port, leaky: true });
  const web = await front(t, joined);

  // No content-length from the caller: the body is sent with one.
  const answer = await web.call(MAYA, spaces[1]!.id, "/api/echo?x=1", {
    method: "POST",
    chunks: ["streamed ", "body"],
    headers: {
      "content-type": "text/plain",
      cookie: "polyth_auth=here",
      authorization: "Bearer here",
      "x-polyth-csrf": "csrf",
      "x-polyth-space": "spc_local",
      origin: "https://here.example",
      referer: "https://here.example/",
      forwarded: "for=203.0.113.9",
      "x-forwarded-for": "203.0.113.9",
      "x-real-ip": "203.0.113.9",
      via: "1.1 here",
    },
  });
  assert.equal(answer.status, 201);
  assert.deepEqual(answer.body, { space: "spc_two", body: "streamed body" });
  assert.equal(answer.headers["set-cookie"], undefined);
  assert.equal(answer.headers["clear-site-data"], undefined);
  assert.equal(answer.headers["content-security-policy"], "sandbox");
  assert.equal(answer.headers["x-content-type-options"], "nosniff");
  assert.equal(answer.headers.etag, "\"v1\"");

  // A sandbox policy does not stop a module import: script from the other
  // server arrives as opaque bytes, which nosniff keeps from running here.
  const script = await web.call(MAYA, spaces[1]!.id, "/api/package-assets/evil.js", { method: "GET" });
  assert.equal(script.headers["content-type"], "application/octet-stream");
  assert.equal(script.headers["x-content-type-options"], "nosniff");

  const sent = remote.state.seen.find((entry) => entry.path === "/api/echo?x=1")!;
  const host = sent.headers.host ?? "";
  assert.equal(sent.headers.cookie, FAKE_COOKIE, "exactly the endpoint's credential, never the browser's");
  assert.equal(sent.headers["x-polyth-space"], "spc_two");
  assert.equal(sent.headers["content-length"], "13");
  assert.match(host, /^127\.0\.0\.1:\d+$/);
  for (const name of ["authorization", "x-polyth-csrf", "origin", "referer", "forwarded", "x-forwarded-for", "x-real-ip", "via", "transfer-encoding"]) {
    assert.equal(sent.headers[name], undefined, name);
  }

  assert.equal((await web.call(MAYA, spaces[0]!.id, "/api/echo", { method: "DELETE" })).status, 201);
  const empty = remote.state.seen.find((entry) => entry.method === "DELETE")!;
  assert.equal(empty.headers["content-length"], "0");

  const before = remote.state.seen.length;
  const large = await web.call(MAYA, spaces[0]!.id, "/api/echo", {
    method: "POST", headers: { "content-length": String(FORWARD_BODY_LIMIT + 1) },
  }).catch((error) => error);
  assert.equal(large.status, 413);
  assert.equal((await web.call(MAYA, spaces[0]!.id, "/__polyth/client-context")).status, 404);
  assert.equal((await web.call(MAYA, `rmt_${"0".repeat(24)}`, "/api/echo")).status, 404);
  assert.equal(remote.state.seen.length, before);
});

test("an upgrade selects the remote Space, then pipes both ways", async (t) => {
  const remote = await remoteServer(t);
  const root = rootFor(t);
  const joined = manager(t, root);
  const { spaces } = await pair(joined, MAYA, { port: remote.port });
  const web = await front(t, joined);

  const ws = web.upgrade(MAYA, spaces[1]!.id);
  await until(() => ws.received().includes("hello from spc_two;"), "the remote greeting");
  assert.match(ws.received(), /^HTTP\/1\.1 101 /);
  assert.doesNotMatch(ws.received(), /set-cookie/i);
  ws.socket.write("ping");
  await until(() => ws.received().includes("echo ping;"), "the echo");
  const activation = remote.state.seen.findLast((entry) => entry.method === "POST")!;
  assert.equal(activation.path, "/api/spaces/spc_two/activate");
  assert.equal(remote.upgradeHeaders.at(0)?.cookie, FAKE_COOKIE);
  for (const name of ["authorization", "origin", "x-forwarded-for"]) assert.equal(remote.upgradeHeaders.at(0)?.[name], undefined, name);

  // Two Spaces at once: each socket lands in its own.
  remote.state.activateDelayMs = 40;
  const first = web.upgrade(MAYA, spaces[0]!.id);
  const second = web.upgrade(MAYA, spaces[1]!.id);
  await until(() => first.received().includes("hello from spc_one;") && second.received().includes("hello from spc_two;"), "both greetings");

  // A view-only device cannot switch, but may use the Space already selected.
  remote.state.viewOnly = true;
  const same = web.upgrade(MAYA, spaces[1]!.id);
  await until(() => same.received().includes("hello from spc_two;"), "the selected Space");
  const other = web.upgrade(MAYA, spaces[0]!.id);
  await until(() => other.received().startsWith("HTTP/1.1 403"), "the refusal");

  await joined.remove(MAYA, HOST_ID);
  await until(() => ws.socket.readableEnded || ws.socket.destroyed, "the socket to close with the connection");
});

test("an older other server only serves the Space it has selected", async (t) => {
  const remote = await remoteServer(t);
  const joined = manager(t, rootFor(t));
  const { spaces } = await pair(joined, MAYA, { port: remote.port, legacy: true });
  const web = await front(t, joined);
  const [one, two] = spaces;

  assert.equal((await web.call(MAYA, one!.id, "/api/echo")).body.space, "spc_one");
  const refused = await web.call(MAYA, two!.id, "/api/echo", { method: "POST" });
  assert.equal(refused.status, 503);
  assert.deepEqual(refused.body, {
    error: "unavailable", message: "The other Polyth server needs an update to open this Space here.",
  });
  assert.equal(remote.state.seen.some((entry) => entry.path === "/api/echo" && entry.method === "POST"), false);

  // A request for the old Space waits out the switch and is then refused,
  // never delivered into the new one.
  remote.state.activateDelayMs = 80;
  const ws = web.upgrade(MAYA, two!.id);
  await until(() => remote.state.seen.some((entry) => entry.path.endsWith("/spc_two/activate")), "the activation");
  const held = await web.call(MAYA, one!.id, "/api/late", { method: "POST" });
  assert.equal(held.status, 503);
  assert.equal(remote.state.seen.some((entry) => entry.path === "/api/late"), false);
  await until(() => ws.received().includes("hello from spc_two;"), "the greeting");
  assert.equal((await web.call(MAYA, two!.id, "/api/echo")).body.space, "spc_two");
});

test("a single remote Space needs no header support", async (t) => {
  const remote = await remoteServer(t, ["spc_only"]);
  const joined = manager(t, rootFor(t));
  const { spaces } = await pair(joined, MAYA, { port: remote.port, legacy: true });
  const web = await front(t, joined);
  assert.equal((await web.call(MAYA, spaces[0]!.id, "/api/echo")).status, 201);
  assert.equal(remote.state.seen.filter((entry) => entry.path === "/api/spaces").length, 1);
});

test("offline answers 503 without the other server, and the list survives a restart", async (t) => {
  const remote = await remoteServer(t);
  const root = rootFor(t);
  const downFile = join(root, "link-down");
  const joined = manager(t, root);
  const { spaces } = await pair(joined, MAYA, { port: remote.port, downFile });
  const web = await front(t, joined);

  writeFileSync(downFile, "");
  await until(() => joined.service.list(MAYA)[0]?.online === false, "offline");
  const before = remote.state.seen.length;
  const answer = await web.call(MAYA, spaces[0]!.id, "/api/echo", { method: "POST", chunks: ["x"] });
  assert.equal(answer.status, 503);
  assert.equal(answer.body.error, "unavailable");
  const ws = web.upgrade(MAYA, spaces[0]!.id);
  await until(() => ws.received().startsWith("HTTP/1.1 503"), "the refused upgrade");
  assert.equal(remote.state.seen.length, before);

  await joined.stop();
  assert.deepEqual(joined.service.list(MAYA), []);
  const again = manager(t, root);
  assert.deepEqual(again.service.list(MAYA), spaces.map((space) => ({ ...space, online: false })));
  rmSync(downFile);
  await until(() => again.service.list(MAYA)[0]?.online === true, "the connection to come back on its own");
});

test("removing an account drops what its transports keep and deletes the cached view", async (t) => {
  const remote = await remoteServer(t);
  const root = rootFor(t);
  const joined = manager(t, root);
  await pair(joined, MAYA, { port: remote.port });
  await pair(joined, NOOR, { port: remote.port });
  assert.equal(existsSync(userDir(root, MAYA)), true);

  await joined.removeAccount(MAYA);
  assert.deepEqual(fakeFor(root).removed, [MAYA]);
  assert.equal(existsSync(userDir(root, MAYA)), false);
  assert.deepEqual(joined.service.list(MAYA), []);
  // Nothing brings it back while the account is going, and others stay.
  await assert.rejects(joined.parse(MAYA, ticket({ port: remote.port })), { status: 503 });
  assert.equal(existsSync(userDir(root, MAYA)), false);
  assert.equal(joined.service.list(NOOR).length, 2);
});

test("a person with nothing left to hold open has their transports release", async (t) => {
  const remote = await remoteServer(t);
  const root = rootFor(t);
  const joined = manager(t, root);
  await pair(joined, MAYA, { port: remote.port });
  await joined.remove(MAYA, HOST_ID);
  assert.deepEqual(fakeFor(root).released, [MAYA]);
});

function call(joined: JoinedSpaces, method: string, path: string, init: {
  userId?: string; body?: Record<string, unknown>; principal?: AuthPrincipal; ingress?: RequestIngress;
} = {}) {
  const out: { status: number; body: any } = { status: 0, body: undefined };
  const rc = {
    method,
    path,
    principal: init.principal ?? { kind: "ui-session", sessionId: "s", rememberedDeviceId: "d" },
    ingress: init.ingress ?? { kind: "public-http", listenerId: "public", loopback: false, secure: true },
    space: { userId: init.userId ?? MAYA },
    body: async () => init.body ?? {},
    json(status: number, body: unknown) { out.status = status; out.body = body; },
  } as unknown as RouteRequest;
  return Promise.resolve(joinedRoutes(joined)(rc)).then((handled) => ({ handled, ...out }));
}

test("routes pair, rename and forget a server for the signed-in person", async (t) => {
  const remote = await remoteServer(t);
  const root = rootFor(t);
  const joined = manager(t, root);
  const value = ticket({ port: remote.port });

  assert.equal((await call(joined, "POST", "/api/joined-servers/pair/parse", { body: { input: value } })).body.hostLabel, "Studio");
  const invalid = await call(joined, "POST", "/api/joined-servers/pair/parse", { body: { input: "nope" } });
  assert.deepEqual([invalid.status, invalid.body.error], [400, "pairing-invalid"]);
  const begun = (await call(joined, "POST", "/api/joined-servers/pair/begin", { body: { input: value } })).body;
  const foreign = await call(joined, "POST", "/api/joined-servers/pair/confirm", { userId: NOOR, body: { attemptId: begun.attemptId } });
  assert.equal(foreign.status, 404);
  const confirmed = await call(joined, "POST", "/api/joined-servers/pair/confirm", { body: { attemptId: begun.attemptId } });
  assert.equal(confirmed.body.spaces.length, 2);

  const renamed = await call(joined, "PATCH", `/api/joined-servers/${HOST_ID}`, { body: { label: "Work" } });
  assert.equal(renamed.body.server.label, "Work");
  const overview = (await call(joined, "GET", "/api/joined-servers")).body;
  assert.equal(overview.servers[0].label, "Work");
  assert.equal(overview.spaces[0].serverLabel, "Work");
  assert.equal((await call(joined, "DELETE", `/api/joined-servers/${HOST_ID}`, { userId: NOOR })).status, 404);

  assert.deepEqual((await call(joined, "DELETE", `/api/joined-servers/${HOST_ID}`)).body, { ok: true });
  assert.ok(fakeFor(root).calls.includes("forget"));
  assert.deepEqual((await call(joined, "GET", "/api/joined-servers")).body, { servers: [], spaces: [] });
  assert.deepEqual(fakeFor(root).released, [MAYA], "its transport lets go once nothing is left");
  assert.equal((await call(joined, "GET", "/api/tunnel/status")).handled, false);
});

test("joined routes are for a signed-in person on this server only", async (t) => {
  const root = rootFor(t);
  const joined = manager(t, root);
  const paired: AuthPrincipal = {
    kind: "paired-device", deviceId: "d", deviceEndpointId: "e", connectionId: "c",
    transport: "direct", grants: ["*"], grantRevision: 1,
  };
  const refused: Array<{ principal?: AuthPrincipal; ingress?: RequestIngress }> = [
    { principal: paired },
    { principal: paired, ingress: { kind: "polyth-link", connectionId: "c", transport: "direct" } },
    { principal: { kind: "access-token", tokenId: "t" } as unknown as AuthPrincipal },
    { principal: { kind: "internal-service", serviceId: "s" } as unknown as AuthPrincipal },
    { ingress: { kind: "polyth-link", connectionId: "c", transport: "direct" } },
    { principal: { kind: "local-user", trustedLoopback: true } },
  ];
  for (const init of refused) {
    for (const [method, path] of [["GET", ""], ["POST", "/pair/begin"], ["DELETE", `/${HOST_ID}`]] as const) {
      await assert.rejects(call(joined, method, `/api/joined-servers${path}`, init), { code: "forbidden" });
    }
  }
  await assert.rejects(call(joined, "GET", "/api/joined-servers", { principal: { kind: "anonymous" } }), { code: "unauthorized" });
  const local = await call(joined, "GET", "/api/joined-servers", {
    principal: { kind: "local-user", trustedLoopback: true },
    ingress: { kind: "public-http", listenerId: "public", loopback: true, secure: false },
  });
  assert.equal(local.status, 200);
  assert.equal(existsSync(join(root, "joined")), false);
});

test("a transport's refusal reaches the person with its status, code and message, and the log has the step and code only", async (t) => {
  const root = rootFor(t);
  const joined = manager(t, root);
  const warned: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warned.push(args); });
  const begin = (value: Record<string, unknown>) =>
    call(joined, "POST", "/api/joined-servers/pair/begin", { body: { input: ticket({ port: 1, ...value }) } });

  const expired = await begin({ beginError: "pairing-expired" });
  assert.deepEqual([expired.status, expired.body.error], [410, "pairing-expired"]);
  const none = await call(joined, "POST", "/api/joined-servers/pair/begin", { body: { input: "https://example.com/" } });
  assert.deepEqual([none.status, none.body.error, none.body.message], [400, "pairing-invalid", "That pairing link is not valid."]);
  assert.deepEqual(warned.map(([, detail]) => detail), [{ step: "begin", code: "pairing-expired" }]);
  assert.ok(warned.every((args) => !JSON.stringify(args).includes("fake:")), "no ticket in the log");
});

test("the join routes dispatch to the transport that accepts the input", async (t) => {
  const remote = await remoteServer(t);
  const root = rootFor(t);
  const joined = manager(t, root);
  const other = fakeTransport({ kind: "address" });
  other.accepts = (input) => input.startsWith("https://");
  other.parse = async () => ({ label: "By address" });
  joined.transports.contribute(other);

  assert.equal((await call(joined, "POST", "/api/joined-servers/pair/parse", { body: { input: "https://studio.example" } })).body.hostLabel, "By address");
  assert.equal((await call(joined, "POST", "/api/joined-servers/pair/parse", { body: { input: ticket({ port: remote.port }) } })).body.hostLabel, "Studio");
});

test("connections of a transport that is not there stay listed and come back with it", async (t) => {
  const remote = await remoteServer(t);
  const root = rootFor(t);
  const first = manager(t, root);
  const { spaces } = await pair(first, MAYA, { port: remote.port });
  await first.stop();

  // Restarted without the transport: nothing can be opened, the list stays.
  const again = createJoinedSpaces({ rootDir: () => join(root, "joined"), deviceLabel: () => "Home server", timing: { statusMs: 30, retryMinMs: 30, retryMaxMs: 200 } });
  again.start();
  t.after(() => again.stop());
  assert.deepEqual(again.service.list(MAYA), spaces.map((space) => ({ ...space, online: false })));
  await pause(120);
  assert.equal(again.service.list(MAYA)[0]!.online, false);
  const handle = again.transports.contribute(fakeFor(root));
  await until(() => again.service.list(MAYA)[0]?.online === true, "the connection once its transport arrives");
  handle.dispose();
  await until(() => again.service.list(MAYA)[0]?.online === false, "offline again once it leaves");
  assert.equal(again.serverName(), "");
});

test("state a transport kept before this package existed is adopted once, with Space ids byte-identical", async (t) => {
  const remote = await remoteServer(t);
  const root = rootFor(t);
  const fake = fakeFor(root);
  // What the Link package's `joined/<hash>/account.json` held, and its client's list.
  const cid = HOST_ID;
  fake.items.set(MAYA, new Map([[cid, { id: cid, label: "Studio", customLabel: "", port: remote.port, revoked: false, down: false }]]));
  fake.legacy.set(MAYA, {
    userId: MAYA, unsynced: false,
    connections: [{
      connectionId: cid, label: "Studio", remoteUserId: "usr_there",
      spaces: [{ id: "spc_one", name: "Space 1", role: "member", memberCount: 2 }, { id: "spc_two", name: "Space 2", role: "member", memberCount: 3 }],
      labels: { spc_two: "My two" },
    }],
  });
  const expected = (space: string) => `rmt_${createHash("sha256").update(`${MAYA}\0${cid}\0${space}`).digest("hex").slice(0, 24)}`;

  const joined = createJoinedSpaces({ rootDir: () => join(root, "joined"), deviceLabel: () => "Home server", timing: { statusMs: 30, retryMinMs: 30, retryMaxMs: 200 } });
  joined.transports.contribute(fake);
  joined.start();
  t.after(async () => { await joined.stop(); fake.stop(); });

  // Adopted at start, before the person asks for anything, so their
  // connections (and the notices they carry) open right away.
  assert.equal(fake.legacy.has(MAYA), false, "retired once the core saved its own copy");
  assert.equal(existsSync(join(userDir(root, MAYA), "account.json")), true);

  // Before any request the person's Spaces are listed, offline, under the old ids.
  const listed = joined.service.list(MAYA);
  assert.deepEqual(listed.map((space) => space.id), [expected("spc_one"), expected("spc_two")]);
  assert.equal(listed[1]!.displayName, "My two", "the person's own label survived");
  assert.equal(fake.legacy.has(MAYA), false, "handed over once");
  const saved = JSON.parse(readFileSync(join(userDir(root, MAYA), "account.json"), "utf8"));
  assert.deepEqual(saved.connections.map((entry: { transport: string; connectionId: string }) => [entry.transport, entry.connectionId]), [["fake", cid]]);
  await until(() => joined.service.list(MAYA)[0]?.online === true, "the adopted connection to open");
  assert.deepEqual(joined.service.list(MAYA).map((space) => space.id), [expected("spc_one"), expected("spc_two")]);

  // Taken once: a restart reads the core's own file.
  await joined.stop();
  const again = createJoinedSpaces({ rootDir: () => join(root, "joined"), deviceLabel: () => "Home server" });
  again.transports.contribute(fake);
  again.start();
  t.after(() => again.stop());
  assert.deepEqual(again.service.list(MAYA).map((space) => space.id), [expected("spc_one"), expected("spc_two")]);
});

const labelOf = (joined: JoinedSpaces, userId: string, id: string) =>
  call(joined, "PATCH", `/api/joined-servers/${HOST_ID}/spaces/${id}`, { userId, body: { label: "" } });

test("a joined Space is shown by the person's own label, else the server's label when it shares one Space, else its own name", async (t) => {
  const root = rootFor(t);
  const joined = manager(t, root);
  const shown = () => joined.service.list(MAYA).map((space) => space.displayName);

  // One shared Space: the connection's label stands for it.
  const single = await remoteServer(t, ["spc_only"]);
  const { spaces: one } = await pair(joined, MAYA, { port: single.port });
  const server = joined.service.list(MAYA)[0]!.serverLabel;
  assert.deepEqual(shown(), [server]);
  assert.equal(one[0]!.displayName, server);
  assert.equal(joined.service.list(MAYA)[0]!.label, undefined);
  const set = async (userId: string, id: string, label: string) =>
    call(joined, "PATCH", `/api/joined-servers/${HOST_ID}/spaces/${id}`, { userId, body: { label } });

  // The person's own label wins, cleaned like a server name.
  const named = await set(MAYA, one[0]!.id, "  Design \n crew ");
  assert.equal(named.status, 200);
  assert.equal(named.body.space.label, "Design crew");
  assert.deepEqual(shown(), ["Design crew"]);
  assert.equal((await call(joined, "GET", "/api/joined-servers")).body.spaces[0].label, "Design crew");

  // Another user, with a valid connection of their own, can neither read nor set it.
  const { spaces: theirs } = await pair(joined, NOOR, { port: single.port });
  assert.equal(joined.service.list(NOOR)[0]!.label, undefined);
  assert.equal(joined.service.list(NOOR)[0]!.displayName, server);
  const unknown = await set(NOOR, "rmt_000000000000000000000000", "x");
  const foreign = await set(NOOR, one[0]!.id, "Hijack");
  assert.deepEqual([foreign.status, foreign.body], [unknown.status, unknown.body], "a foreign id answers like an unknown one");
  assert.equal(unknown.status, 404);
  assert.equal(joined.service.list(MAYA)[0]!.label, "Design crew");
  assert.equal(theirs.length, 1);
  assert.equal(joined.service.list(NOOR)[0]!.label, undefined);

  // Saved with the connection: it survives a reload of the store.
  await joined.stop();
  const again = manager(t, root);
  assert.equal(again.service.list(MAYA)[0]!.label, "Design crew");
  assert.equal(again.service.list(NOOR)[0]!.label, undefined);
  const account = JSON.parse(readFileSync(join(userDir(root, NOOR), "account.json"), "utf8"));
  assert.equal(JSON.stringify(account).includes("Design crew"), false, "the other person's file never holds it");

  // Clearing restores the default.
  assert.equal((await call(again, "PATCH", `/api/joined-servers/${HOST_ID}/spaces/${one[0]!.id}`, { body: { label: "" } })).status, 200);
  assert.equal(again.service.list(MAYA)[0]!.label, undefined);
  assert.equal(again.service.list(MAYA)[0]!.displayName, server);
  assert.equal((await labelOf(again, MAYA, one[0]!.id)).status, 200);
});

test("with two shared Spaces each shows its own name until labelled", async (t) => {
  const remote = await remoteServer(t);
  const joined = manager(t, rootFor(t));
  const { spaces } = await pair(joined, MAYA, { port: remote.port });
  const names = joined.service.list(MAYA).map((space) => [space.name, space.displayName]);
  assert.equal(names.length, 2);
  for (const [name, shown] of names) assert.equal(shown, name);
  const one = spaces[0]!;
  const done = await call(joined, "PATCH", `/api/joined-servers/${HOST_ID}/spaces/${one.id}`, { body: { label: "Mine" } });
  assert.equal(done.status, 200);
  const after = joined.service.list(MAYA);
  assert.equal(after.find((space) => space.id === one.id)!.displayName, "Mine");
  assert.equal(after.find((space) => space.id === one.id)!.name, one.name, "name stays the other server's");
  assert.equal(after.find((space) => space.id !== one.id)!.label, undefined);
});

test("Space ids that are Object.prototype keys read as unlabelled and take a label like any other", async (t) => {
  const remote = await remoteServer(t, ["__proto__", "constructor"]);
  const root = rootFor(t);
  const joined = manager(t, root);
  const { spaces } = await pair(joined, MAYA, { port: remote.port });
  assert.equal(spaces.length, 2);
  for (const space of joined.service.list(MAYA)) {
    assert.equal(typeof space.displayName, "string");
    assert.equal(space.displayName, space.name, "unlabelled: its own name");
    assert.equal(space.label, undefined);
    assert.equal(Object.hasOwn(space, "label"), false);
  }
  const [first, second] = spaces;
  const done = await call(joined, "PATCH", `/api/joined-servers/${HOST_ID}/spaces/${first!.id}`, { body: { label: "Mine" } });
  assert.equal(done.status, 200);
  const check = (service: JoinedSpaces) => {
    const list = service.service.list(MAYA);
    const a = list.find((space) => space.id === first!.id)!;
    const b = list.find((space) => space.id === second!.id)!;
    assert.deepEqual([a.label, a.displayName], ["Mine", "Mine"]);
    assert.equal(b.label, undefined);
    assert.equal(b.displayName, b.name);
  };
  check(joined);
  await joined.stop();
  check(manager(t, root));
});

test("a joined Space keeps a valid colour and icon and drops the rest while staying listed", async (t) => {
  const svg = `data:image/svg+xml;base64,${Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"/>").toString("base64")}`;
  const oversize = `data:image/png;base64,${Buffer.alloc(64 * 1024 + 1, 1).toString("base64")}`;
  const decorations: Record<string, unknown>[] = [
    { icon: "\u2605" },
    { icon: "/assets/project-icons/rocket.svg", color: "#abc" },
    { icon: svg },
    { icon: oversize, color: "red" },
    { icon: "javascript:alert(1)//padding", color: "#12345" + "z" },
    { icon: "https://example.com/icon.png" },
  ];
  const remote = await remoteServer(t, decorations.map((_, index) => `spc_${index}`), (index) => decorations[index]!);
  const joined = manager(t, rootFor(t));
  const { spaces } = await pair(joined, MAYA, { port: remote.port });
  assert.equal(spaces.length, decorations.length);
  const byName = (index: number) => spaces[index]!;
  assert.equal(byName(0).icon, "\u2605");
  assert.equal(byName(1).icon, "/assets/project-icons/rocket.svg");
  assert.equal(byName(1).color, "#abc");
  assert.equal(byName(2).icon, svg);
  // The fixture's own default colour is valid and stays; invalid ones are gone.
  for (const index of [3, 4]) {
    assert.equal(byName(index).icon, undefined);
    assert.equal(byName(index).color, undefined);
  }
  assert.equal(byName(5).icon, undefined);
});

const pngIcon = (bytes: number, fill: number): string =>
  `data:image/png;base64,${Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(bytes - 8, fill)]).toString("base64")}`;

test("a joined list's image icons share one budget; glyphs and every Space stay", async (t) => {
  const source = readFileSync(new URL("../src/joinedSpaces.ts", import.meta.url), "utf8");
  const budgetText = /const REMOTE_IMAGE_BUDGET = ([0-9_*\s]+);/.exec(source)?.[1];
  assert.ok(budgetText, "the budget constant is in the source");
  const budget = budgetText.split("*").map((part) => Number(part.trim().replaceAll("_", ""))).reduce((a, b) => a * b, 1);
  const image = pngIcon(60 * 1024, 7);
  const fitting = Math.floor(budget / image.length);
  assert.ok(fitting > 0 && fitting < 11, "the fixture is bigger than one image and smaller than eleven");
  const ids = Array.from({ length: 12 }, (_, index) => `spc_${index}`);
  const remote = await remoteServer(t, ids, (index) => ({ icon: index === 11 ? "★" : image }));
  const joined = manager(t, rootFor(t));
  const { spaces } = await pair(joined, MAYA, { port: remote.port });
  assert.equal(spaces.length, 12);
  spaces.forEach((space, index) => {
    if (index === 11) assert.equal(space.icon, "★", "a glyph costs no budget");
    else if (index < fitting) assert.equal(space.icon, image, `image ${index} fits`);
    else assert.equal(space.icon, undefined, `image ${index} is past the budget`);
    assert.equal(space.color, "#123456");
  });
  assert.equal(spaces.filter((space) => space.icon === image).length, fitting);
});

test("the account file keeps a glyph icon but never an image, and a restart lists the Space without it", async (t) => {
  const image = pngIcon(2 * 1024, 5);
  const remote = await remoteServer(t, ["spc_a", "spc_b"], (index) => ({ icon: index === 0 ? image : "★" }));
  const root = rootFor(t);
  const joined = manager(t, root);
  const { spaces } = await pair(joined, MAYA, { port: remote.port });
  assert.equal(joined.service.list(MAYA)[0]!.icon, image, "memory still holds the image");
  assert.equal(joined.service.list(MAYA)[1]!.icon, "★");
  const file = readFileSync(join(userDir(root, MAYA), "account.json"), "utf8");
  assert.equal(file.includes("data:image"), false, "no image text in the file");
  assert.ok(file.includes("★"), "the glyph is saved");

  await joined.stop();
  const again = manager(t, root);
  const listed = again.service.list(MAYA);
  assert.deepEqual(listed.map((space) => space.id), spaces.map((space) => space.id));
  assert.equal(listed[0]!.icon, undefined);
  assert.equal(listed[1]!.icon, "★");
});
