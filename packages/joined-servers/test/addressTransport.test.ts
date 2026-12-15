import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer as createHttpServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { createAddressTransport, addressOrigin } from "../src/addressTransport.ts";
import { classifyAddress } from "../src/outbound.ts";
import { proxyJson, relayUpgrade } from "../src/joinedForward.ts";

const MAYA = "usr_maya";
const NOOR = "usr_noor";
const OWNER = { instanceOwner: true };
const MEMBER = { instanceOwner: false };
const TOKEN = "pth_secret_token_value_123456";
const DEVICE_CODE = "device-code-secret-0001";

const tmp = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), "address-transport-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function selfSigned(dir: string): { key: string; cert: string } {
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"),
  ], { stdio: "ignore" });
  return { key: readFileSync(join(dir, "k.pem"), "utf8"), cert: readFileSync(join(dir, "c.pem"), "utf8") };
}

const refused = (status: number, code: string) => (error: unknown): boolean => {
  const e = error as { status?: number; code?: string };
  return e.status === status && e.code === code;
};

interface Seen { method: string; path: string; headers: IncomingHttpHeaders; body: string }

/** A stand-in for another Polyth server: just the routes the address flow touches. */
async function fakePolyth(t: TestContext, mode: "https" | "http", tls?: { key: string; cert: string }) {
  const state = {
    seen: [] as Seen[],
    /** What the token poll answers: pending until the test changes it. */
    decision: "pending" as "pending" | "issued" | "denied" | "expired",
    revoked: false,
    statusBody: { state: "ready", serverName: "Maya's server" } as Record<string, unknown>,
    expiresIn: 600,
    upgradeAuth: [] as Array<string | undefined>,
  };
  const handler = (req: IncomingMessage, res: import("node:http").ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      state.seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      const send = (status: number, json: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(json));
      };
      if (req.method === "GET" && req.url === "/api/auth/status") return send(200, state.statusBody);
      if (req.method === "POST" && req.url === "/api/auth/cli/device") {
        if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) return send(403, { error: "forbidden" });
        return send(200, { deviceCode: DEVICE_CODE, userCode: "ABCD-EFGH", expiresIn: state.expiresIn, interval: 1, verificationPath: "/?settings=command-line" });
      }
      if (req.method === "POST" && req.url === "/api/auth/cli/device/token") {
        if (JSON.parse(body || "{}").deviceCode !== DEVICE_CODE) return send(410, { error: "expired" });
        if (state.decision === "denied") return send(403, { error: "forbidden" });
        if (state.decision === "expired") return send(410, { error: "expired" });
        if (state.decision === "issued") return send(200, { status: "issued", token: TOKEN, summary: { id: "tok_1" } });
        return send(200, { status: "pending", interval: 1 });
      }
      if (req.method === "POST" && req.url === "/api/auth/cli/logout") return send(200, { ok: true });
      if (req.method === "GET" && req.url === "/api/spaces") {
        if (req.headers.authorization !== `Bearer ${TOKEN}` || state.revoked) return send(401, { error: "unauthorized" });
        return send(200, { spaces: [{ id: "spc_one" }] });
      }
      send(404, { error: "not-found" });
    });
  };
  const server: Server = mode === "https" ? createHttpsServer({ key: tls!.key, cert: tls!.cert }, handler) : createHttpServer(handler);
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket: Duplex, head) => {
    state.upgradeAuth.push(req.headers.authorization);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(`hello host=${req.headers.host}`);
      ws.on("message", (m) => ws.send(`echo ${m.toString()}`));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve)); // dual-stack
  const port = (server.address() as AddressInfo).port;
  t.after(() => { wss.close(); server.closeAllConnections(); server.close(); });
  return { state, port, origin: `${mode}://localhost:${port}` };
}

/** Joins the fake server end to end and returns what the tests need. */
async function joined(t: TestContext) {
  const dir = tmp(t);
  const tls = selfSigned(dir);
  const remote = await fakePolyth(t, "https", tls);
  const transport = createAddressTransport({ rootDir: () => join(dir, "data"), ca: tls.cert, requestMs: 3_000, waitMs: 1_500, pollMs: 20 });
  t.after(() => transport.closeAll());
  const join_ = async (userId = MAYA) => {
    const attempt = await transport.begin(userId, remote.origin, "My server", OWNER);
    remote.state.decision = "issued";
    return { attempt, connection: await transport.confirm(userId, attempt.attemptId) };
  };
  return { dir, tls, remote, transport, join: join_ };
}

test("accepts takes https addresses and loopback http, not links or other schemes", () => {
  const transport = createAddressTransport({ rootDir: () => "/nonexistent" });
  for (const yes of ["https://polyth.example.com", "https://polyth.example.com/some/path?x=1", "http://127.0.0.1:8080", "http://localhost:3000", "http://[::1]:3000"]) {
    assert.equal(transport.accepts(yes), true, yes);
  }
  for (const no of ["http://polyth.example.com", "ftp://x.example.com", "polyth://pair?x=1", "polyth.example.com", "javascript:alert(1)", "https://a b.example.com", ""]) {
    assert.equal(transport.accepts(no), false, no);
  }
  assert.throws(() => addressOrigin("https://user:pass@polyth.example.com"), refused(400, "address-invalid"));
  assert.equal(addressOrigin("https://polyth.example.com/ignored/path?q=1#h").href, "https://polyth.example.com/");
});

test("parse reads the server name from the status answer, else the host name", async (t) => {
  const { remote, transport } = await joined(t);
  assert.deepEqual(await transport.parse(MAYA, remote.origin, OWNER), { label: "Maya's server" });
  remote.state.statusBody = { state: "ready" };
  assert.deepEqual(await transport.parse(MAYA, remote.origin, OWNER), { label: "localhost" });
  remote.state.statusBody = { hello: "web page" };
  await assert.rejects(() => transport.parse(MAYA, remote.origin, OWNER), refused(422, "not-polyth-server"));
});

test("begin sends no Origin or Sec-Fetch-Site and returns only the user code and the approval page", async (t) => {
  const { remote, transport } = await joined(t);
  const attempt = await transport.begin(MAYA, `${remote.origin}/ignored`, "My server", OWNER);
  const post = remote.state.seen.find((entry) => entry.path === "/api/auth/cli/device")!;
  assert.equal(post.headers.origin, undefined);
  assert.equal(post.headers["sec-fetch-site"], undefined);
  assert.deepEqual(JSON.parse(post.body), { label: "My server", profile: "joined-server" });
  assert.equal(attempt.step, "approve-elsewhere");
  assert.equal(attempt.detail.userCode, "ABCD-EFGH");
  const url = new URL(attempt.detail.verificationUrl!);
  assert.equal(url.origin, remote.origin);
  assert.equal(url.searchParams.get("settings"), "command-line");
  assert.equal(url.searchParams.get("code"), "ABCD-EFGH");
  assert.ok(!JSON.stringify(attempt).includes(DEVICE_CODE), "the device code never reaches the person's UI");
});

test("confirm answers authorization-pending (409, retryable) until approved, then stores the token privately", async (t) => {
  const { dir, remote, transport } = await joined(t);
  const attempt = await transport.begin(MAYA, remote.origin, "My server", OWNER);
  await assert.rejects(() => transport.confirm(MAYA, attempt.attemptId), refused(409, "authorization-pending"));
  // The attempt is still alive: confirming again after the approval completes it.
  remote.state.decision = "issued";
  const connection = await transport.confirm(MAYA, attempt.attemptId);
  assert.match(connection.id, /^adr_[0-9a-f]{24}$/);
  assert.equal(connection.label, "Maya's server");
  assert.equal(JSON.stringify(connection).includes(TOKEN), false);

  const personDir = join(dir, "data", createHash("sha256").update(MAYA).digest("hex").slice(0, 32));
  assert.equal(statSync(personDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(personDir, "address.json")).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(personDir), ["address.json"], "no temp file stays behind");
  const stored = JSON.parse(readFileSync(join(personDir, "address.json"), "utf8"));
  assert.equal(stored.connections[0].token, TOKEN);
  assert.equal(stored.connections[0].origin, remote.origin);
  assert.deepEqual((await transport.list(MAYA)).map((item) => item.id), [connection.id]);
  assert.deepEqual(await transport.list(NOOR), [], "another person sees nothing");
  await assert.rejects(() => transport.open(NOOR, connection.id), refused(404, "device-unknown"));
  // The attempt is spent.
  await assert.rejects(() => transport.confirm(MAYA, attempt.attemptId), refused(404, "not-found"));
});

test("confirm reports a denial and an expiry clearly and ends the attempt", async (t) => {
  const { remote, transport } = await joined(t);
  const denied = await transport.begin(MAYA, remote.origin, "x", OWNER);
  remote.state.decision = "denied";
  await assert.rejects(() => transport.confirm(MAYA, denied.attemptId), refused(403, "authorization-denied"));
  await assert.rejects(() => transport.confirm(MAYA, denied.attemptId), refused(404, "not-found"));
  const expired = await transport.begin(MAYA, remote.origin, "x", OWNER);
  remote.state.decision = "expired";
  await assert.rejects(() => transport.confirm(MAYA, expired.attemptId), refused(410, "authorization-expired"));
  assert.deepEqual(await transport.list(MAYA), []);
});

test("open hands out the bearer; status maps 401 to revoked and an unreachable server to offline", async (t) => {
  const { remote, transport, join: signIn } = await joined(t);
  const { connection } = await signIn();
  const endpoint = await transport.open(MAYA, connection.id);
  assert.equal(endpoint.origin, remote.origin);
  assert.deepEqual(endpoint.auth, { authorization: `Bearer ${TOKEN}` });
  assert.equal(endpoint.allowPrivateNetwork, true, "the owner joined it");
  assert.equal(await transport.status(MAYA, connection.id, endpoint), "connected");
  remote.state.revoked = true;
  assert.equal(await transport.status(MAYA, connection.id, endpoint), "revoked");
  remote.state.revoked = false;
  const probe = remote.state.seen.filter((entry) => entry.path === "/api/spaces").at(-1)!;
  assert.equal(probe.headers.origin, undefined);
});

test("JSON and WebSocket upgrade over https carry the bearer, SNI/Host of the origin, and no foreign credentials", async (t) => {
  const { remote, transport, join: signIn } = await joined(t);
  const { connection } = await signIn();
  const endpoint = await transport.open(MAYA, connection.id);
  const json = await proxyJson(endpoint, { path: "/api/spaces", timeoutMs: 3_000 });
  assert.equal(json.status, 200);
  assert.deepEqual(json.body, { spaces: [{ id: "spc_one" }] });
  const seen = remote.state.seen.filter((entry) => entry.path === "/api/spaces").at(-1)!;
  assert.equal(seen.headers.host, `localhost:${remote.port}`);
  assert.equal(seen.headers.cookie, undefined);

  // A browser upgrade on this server, relayed to the other one over TLS.
  const front = createHttpServer();
  front.on("upgrade", (req, socket, head) => {
    void relayUpgrade(endpoint, { path: "/ws", req, socket, head, timeoutMs: 3_000, track: () => () => {} });
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  t.after(() => { front.closeAllConnections(); front.close(); });
  const client = new WebSocket(`ws://127.0.0.1:${(front.address() as AddressInfo).port}/ws`, {
    headers: { authorization: "Bearer this-servers-own-credential", cookie: "polyth_session=mine" },
  });
  const messages: string[] = [];
  client.on("message", (data) => messages.push(data.toString()));
  await new Promise<void>((resolve, reject) => { client.once("open", resolve); client.once("error", reject); });
  client.send("ping");
  await until(() => messages.length >= 2);
  assert.equal(messages[0], `hello host=localhost:${remote.port}`);
  assert.equal(messages[1], "echo ping");
  assert.deepEqual(remote.state.upgradeAuth, [`Bearer ${TOKEN}`], "only the endpoint's own credential crosses");
  client.close();
});

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail("timed out");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

test("forget asks the other server to log out with the bearer, then deletes the entry; removeAccount deletes the directory", async (t) => {
  const { dir, remote, transport, join: signIn } = await joined(t);
  const { connection } = await signIn();
  await transport.forget(MAYA, connection.id);
  const logout = remote.state.seen.find((entry) => entry.path === "/api/auth/cli/logout")!;
  assert.equal(logout.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(await transport.list(MAYA), []);
  assert.equal(readFileSync(join(dir, "data", createHash("sha256").update(MAYA).digest("hex").slice(0, 32), "address.json"), "utf8").includes(TOKEN), false);
  await transport.removeAccount(MAYA);
  assert.equal(existsSync(join(dir, "data", createHash("sha256").update(MAYA).digest("hex").slice(0, 32))), false);
});

test("the token appears in no error, attempt or listing", async (t) => {
  const { remote, transport, join: signIn } = await joined(t);
  const { attempt, connection } = await signIn();
  const everything = JSON.stringify([attempt, connection, await transport.list(MAYA)]);
  assert.equal(everything.includes(TOKEN), false);
  assert.equal(everything.includes(DEVICE_CODE), false);
  remote.state.revoked = true;
  const errors: string[] = [];
  const next = await transport.begin(MAYA, remote.origin, "x", OWNER);
  remote.state.decision = "denied";
  await transport.confirm(MAYA, next.attemptId).catch((error: Error) => errors.push(error.message));
  assert.equal(errors.join("").includes(DEVICE_CODE), false);
});

test("plain http works only for loopback, and only for the owner", async (t) => {
  const remote = await fakePolyth(t, "http");
  const dir = tmp(t);
  const transport = createAddressTransport({ rootDir: () => dir, waitMs: 500, pollMs: 20 });
  const origin = `http://127.0.0.1:${remote.port}`;
  assert.deepEqual(await transport.parse(MAYA, origin, OWNER), { label: "Maya's server" });
  await assert.rejects(() => transport.parse(MAYA, origin, MEMBER), refused(403, "address-private-forbidden"));
  await assert.rejects(() => transport.parse(MAYA, "http://polyth.example.com"), refused(400, "address-invalid"));
});

test("SSRF: metadata, link-local, unspecified and multicast are refused for everyone; private ranges only for the owner", async (t) => {
  const dir = tmp(t);
  const transport = createAddressTransport({ rootDir: () => dir, requestMs: 1_000 });
  for (const host of ["169.254.169.254", "169.254.10.10", "[fe80::1]", "0.0.0.0", "[::]", "224.0.0.1", "[ff02::1]", "[::ffff:169.254.169.254]", "metadata.google.internal", "[fd00:ec2::254]"]) {
    for (const context of [OWNER, MEMBER]) {
      await assert.rejects(() => transport.parse(MAYA, `https://${host}`, context), refused(403, "address-forbidden"), `${host} ${JSON.stringify(context)}`);
    }
  }
  for (const host of ["127.0.0.1", "10.1.2.3", "172.16.0.9", "192.168.1.5", "100.64.0.1", "[::1]", "[fd12::1]", "[::ffff:10.0.0.1]"]) {
    await assert.rejects(() => transport.begin(MAYA, `https://${host}`, "x", MEMBER), refused(403, "address-private-forbidden"), host);
    await assert.rejects(() => transport.parse(MAYA, `https://${host}`), refused(403, "address-private-forbidden"), `${host} without a context`);
  }
});

test("SSRF: a name that resolves to a refused or (for a non-owner) private address is refused on every connect", async (t) => {
  const dir = tmp(t);
  let answers = [{ address: "169.254.169.254", family: 4 }];
  const resolver = async () => answers;
  const transport = createAddressTransport({ rootDir: () => dir, requestMs: 1_000, resolver });
  // Rebinding: the resolver's answer changes between calls; each connect is vetted afresh.
  await assert.rejects(() => transport.parse(MAYA, "https://rebind.example.com", OWNER), refused(403, "address-forbidden"));
  answers = [{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }];
  await assert.rejects(() => transport.parse(MAYA, "https://mixed.example.com", OWNER), refused(403, "address-forbidden"));
  answers = [{ address: "10.0.0.8", family: 4 }];
  await assert.rejects(() => transport.parse(MAYA, "https://internal.example.com", MEMBER), refused(403, "address-private-forbidden"));
});

test("classifyAddress", () => {
  const table: Array<[string, string]> = [
    ["8.8.8.8", "public"], ["93.184.216.34", "public"], ["2606:4700:4700::1111", "public"],
    ["127.0.0.1", "loopback"], ["127.9.9.9", "loopback"], ["::1", "loopback"],
    ["10.0.0.1", "private"], ["172.15.0.1", "public"], ["172.16.0.1", "private"], ["172.31.255.255", "private"], ["172.32.0.1", "public"],
    ["192.168.0.1", "private"], ["100.64.0.1", "private"], ["100.127.255.255", "private"], ["100.128.0.1", "public"], ["fc00::1", "private"], ["fdff::1", "private"],
    ["169.254.0.1", "refused"], ["169.254.169.254", "refused"], ["fe80::1", "refused"], ["febf::1", "refused"], ["0.0.0.0", "refused"], ["::", "refused"],
    ["224.0.0.1", "refused"], ["239.1.1.1", "refused"], ["255.255.255.255", "refused"], ["ff02::1", "refused"],
    ["::ffff:127.0.0.1", "loopback"], ["::ffff:7f00:1", "loopback"], ["::ffff:169.254.169.254", "refused"], ["::ffff:a9fe:a9fe", "refused"], ["64:ff9b::a9fe:a9fe", "refused"],
    ["100.100.100.200", "refused"], ["not an ip", "refused"],
  ];
  for (const [ip, expected] of table) assert.equal(classifyAddress(ip), expected, ip);
});

test("TLS verification stays on: an untrusted certificate is not accepted", async (t) => {
  const dir = tmp(t);
  const tls = selfSigned(dir);
  const remote = await fakePolyth(t, "https", tls);
  const transport = createAddressTransport({ rootDir: () => join(dir, "data"), requestMs: 2_000 }); // no test CA
  await assert.rejects(() => transport.parse(MAYA, remote.origin, OWNER), refused(502, "address-unreachable"));
});
