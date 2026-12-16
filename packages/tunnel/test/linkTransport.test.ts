import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveClientBinary } from "../src/joinedClient.ts";
import { createLinkTransport, joinErrorFor, type LinkTransport } from "../src/linkTransport.ts";

const FAKE = join(import.meta.dirname, "fixtures", "fake-link-client.mjs");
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

/** The other Polyth server: answers every request with its path. */
async function remoteServer(t: TestContext): Promise<number> {
  const server: Server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ path: req.url }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (server.address() as AddressInfo).port;
}

const ticket = (value: Record<string, unknown>): string =>
  `fake:${Buffer.from(JSON.stringify({ id: HOST_ID, label: "Studio", ...value })).toString("base64url")}`;

const rootFor = (t: TestContext): string => {
  const root = mkdtempSync(join(tmpdir(), "polyth-link-transport-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

function transportFor(t: TestContext, root: string, env: NodeJS.ProcessEnv = {}): LinkTransport {
  const transport = createLinkTransport({
    rootDir: () => join(root, "joined"),
    serverName: () => "Home server",
    env: { ...process.env, POLYTH_LINK_CLIENT: FAKE, ANTHROPIC_API_KEY: "not-for-the-client", ...env },
    requestMs: 5_000,
  });
  t.after(() => transport.closeAll());
  return transport;
}

const userDir = (root: string, userId: string): string =>
  join(root, "joined", createHash("sha256").update(userId).digest("hex").slice(0, 32));

const lines = (file: string): any[] =>
  existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];

async function pair(transport: LinkTransport, userId: string, value: Record<string, unknown>) {
  const attempt = await transport.begin(userId, ticket(value), "Home server");
  return transport.confirm(userId, attempt.attemptId);
}

/** One request through the endpoint a transport opened. */
const through = (endpoint: { origin: string; auth: Record<string, string> }, path: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const url = new URL(endpoint.origin);
    const req = request({ host: url.hostname, port: url.port, path, headers: endpoint.auth, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
    req.end();
  });

test("the client binary override wins and a missing one resolves to nothing", () => {
  assert.equal(resolveClientBinary({ env: { POLYTH_LINK_CLIENT: FAKE } }), FAKE);
  assert.equal(resolveClientBinary({ env: {}, exists: () => false }), null);
  assert.equal(
    resolveClientBinary({ env: {}, resourcesDir: "/res", platform: "linux", exists: (path) => path.startsWith("/res") }),
    join("/res", "polyth-link", "polyth-link-client"),
  );
});

test("the newer local build wins, so a months-old release build cannot shadow today's debug build", () => {
  const release = join("/repo", "target", "release", "polyth-link-client");
  const debug = join("/repo", "target", "debug", "polyth-link-client");
  const lookup = (times: Record<string, number>, resourcesDir?: string) => resolveClientBinary({
    env: {}, platform: "linux", repoRoot: "/repo", ...(resourcesDir ? { resourcesDir } : {}),
    exists: (path) => path in times, modifiedAt: (path) => times[path] ?? 0,
  });
  assert.equal(lookup({ [release]: 100, [debug]: 200 }), debug);
  assert.equal(lookup({ [release]: 300, [debug]: 200 }), release);
  assert.equal(lookup({ [release]: 200, [debug]: 200 }), release);
  assert.equal(lookup({ [debug]: 200 }), debug);
  const packaged = join("/res", "polyth-link", "polyth-link-client");
  assert.equal(lookup({ [packaged]: 1, [release]: 100, [debug]: 200 }, "/res"), packaged);
});

test("it recognises Polyth Link pairing links and invitations, and nothing else", (t) => {
  const transport = transportFor(t, rootFor(t));
  assert.equal(transport.kind, "link");
  assert.equal(transport.accepts("polyth://pair?v=1&t=abc"), true);
  assert.equal(transport.accepts("Join me: https://polyth.app/join#v=1&t=abc thanks"), true);
  assert.equal(transport.accepts("https://studio.example.com"), false);
  assert.equal(transport.accepts("nope"), false);
  assert.equal(transport.serverName?.(), "Home server");
});

test("a client that ends before answering is this server's problem, not the other server's", async (t) => {
  const root = rootFor(t);
  // What a client built before `stdio` existed does.
  const stale = join(root, "stale-link-client");
  writeFileSync(stale, "#!/bin/sh\necho \"unknown command $1\" >&2\nexit 2\n", { mode: 0o755 });
  const transport = transportFor(t, root, { POLYTH_LINK_CLIENT: stale });
  const logged: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logged.push(args); });

  await assert.rejects(transport.parse(MAYA, ticket({ port: 1 })), (error: Error & { status?: number; code?: string }) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, "link-client-start-failed");
    assert.match(error.message, /Link client on this server could not start/);
    assert.doesNotMatch(error.message, /not reachable/);
    return true;
  });
  assert.match(String(logged.at(-1)?.[0]), /ended before answering \(exit code 2\)/);
});

test("pairing reads the server, compares words and lists the connection", async (t) => {
  const root = rootFor(t);
  const transport = transportFor(t, root);

  assert.deepEqual(await transport.parse(MAYA, ticket({})), { label: "Studio" });
  const live = await transport.begin(MAYA, ticket({}), "Home server");
  assert.equal(live.step, "confirm");
  assert.equal(live.transport, "link");
  assert.deepEqual(live.detail, { words: "amber river stone", fingerprint: "abcd…1234", invitation: "0" });
  assert.equal(JSON.stringify(live).includes("fake:"), false);
  const invitation = await transport.begin(MAYA, ticket({ invitation: true }), "Home server");
  assert.equal(invitation.detail.invitation, "1", "an invitation has nobody to compare words with");

  const connection = await transport.confirm(MAYA, live.attemptId);
  assert.deepEqual(connection, { id: HOST_ID, label: "Studio", revoked: false });
  assert.deepEqual(await transport.list(MAYA), [connection]);
  assert.deepEqual(await transport.list(NOOR), [], "another person has their own client and no connections");

  const dir = userDir(root, MAYA);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "client")).mode & 0o777, 0o700);
  const env = JSON.parse(readFileSync(join(dir, "client", "env.json"), "utf8")) as string[];
  assert.equal(env.some((name) => name === "ANTHROPIC_API_KEY" || name.startsWith("POLYTH_")), false);
  assert.deepEqual(lines(join(dir, "client", "labels.jsonl")), ["Home server", "Home server"]);

  assert.deepEqual(await transport.rename(MAYA, HOST_ID, "Work"), { id: HOST_ID, label: "Work", revoked: false });
  assert.equal((await transport.list(MAYA))[0]!.label, "Work");
  await assert.rejects(transport.rename(NOOR, HOST_ID, "mine"), { status: 404, code: "device-unknown" });
  await transport.cancel(MAYA, invitation.attemptId);
});

test("open claims the proxy session and hands back an origin and the cookie, status follows the link", async (t) => {
  const port = await remoteServer(t);
  const root = rootFor(t);
  const downFile = join(root, "link-down");
  const transport = transportFor(t, root);
  await pair(transport, MAYA, { port, downFile });

  const endpoint = await transport.open(MAYA, HOST_ID);
  assert.match(endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(Object.keys(endpoint.auth), ["cookie"]);
  assert.match(endpoint.auth.cookie!, /^polyth_link_proxy_\d+=[0-9a-f]{64}$/);
  assert.deepEqual(await through(endpoint, "/api/spaces"), { status: 200, body: JSON.stringify({ path: "/api/spaces" }) });
  assert.equal((await through({ ...endpoint, auth: {} }, "/api/spaces")).status, 401, "the proxy wants the cookie");
  assert.equal(await transport.status(MAYA, HOST_ID, endpoint), "connected");
  // An endpoint the transport did not open for this connection is not trusted.
  assert.equal(await transport.status(MAYA, HOST_ID, { ...endpoint, origin: "http://127.0.0.1:1" }), "offline");

  writeFileSync(downFile, "");
  assert.equal(await transport.status(MAYA, HOST_ID, endpoint), "reconnecting");
  rmSync(downFile);
  assert.equal(await transport.status(MAYA, HOST_ID, endpoint), "connected");
});

test("a client that dies leaves its endpoints offline and is started again by the next open", async (t) => {
  const port = await remoteServer(t);
  const root = rootFor(t);
  const transport = transportFor(t, root);
  await pair(transport, MAYA, { port });
  const endpoint = await transport.open(MAYA, HOST_ID);
  const pidFile = join(userDir(root, MAYA), "client", "pid");
  const first = Number(readFileSync(pidFile, "utf8"));

  process.kill(first, "SIGKILL");
  await until(() => !alive(first), "the client to end");
  // The exit is noticed on the event loop.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await transport.status(MAYA, HOST_ID, endpoint), "offline");
  const again = await transport.open(MAYA, HOST_ID);
  assert.equal(await transport.status(MAYA, HOST_ID, again), "connected");
  assert.notEqual(Number(readFileSync(pidFile, "utf8")), first);
});

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test("forgetting a server tells the client, and releasing stops it", async (t) => {
  const port = await remoteServer(t);
  const root = rootFor(t);
  const transport = transportFor(t, root);
  await pair(transport, MAYA, { port });
  const pid = Number(readFileSync(join(userDir(root, MAYA), "client", "pid"), "utf8"));

  await transport.forget(MAYA, HOST_ID);
  assert.ok(lines(join(userDir(root, MAYA), "client", "calls.jsonl")).includes("forget"));
  assert.deepEqual(await transport.list(MAYA), []);
  await transport.release(MAYA);
  await until(() => !alive(pid), "the client to stop");
});

test("removing an account stops its client and deletes its keys, and only its own", async (t) => {
  const port = await remoteServer(t);
  const root = rootFor(t);
  const transport = transportFor(t, root);
  await pair(transport, MAYA, { port });
  await pair(transport, NOOR, { port });
  const pid = Number(readFileSync(join(userDir(root, MAYA), "client", "pid"), "utf8"));
  assert.equal(alive(pid), true);

  await transport.removeAccount(MAYA);
  assert.equal(alive(pid), false);
  assert.equal(existsSync(userDir(root, MAYA)), false);
  assert.equal(existsSync(userDir(root, NOOR)), true);
  assert.equal((await transport.list(NOOR)).length, 1);
});

test("a link that stopped working says so instead of calling the other server unreachable", async (t) => {
  const transport = transportFor(t, rootFor(t));
  const refusal = async (step: "begin" | "confirm", value: Record<string, unknown>) => {
    try {
      const attempt = await transport.begin(MAYA, ticket({ port: 1, ...value }), "Home server");
      if (step === "confirm") await transport.confirm(MAYA, attempt.attemptId);
    } catch (error) {
      const { status, code, message } = error as { status: number; code: string; message: string };
      return { status, code, message };
    }
    return assert.fail("the pairing was refused");
  };

  // An older host drops a cancelled link without a reason.
  const cancelled = await refusal("begin", { beginError: "transport-protocol-error" });
  assert.deepEqual([cancelled.status, cancelled.code], [410, "transport-protocol-error"]);
  assert.match(cancelled.message, /no longer works/);
  // A newer host says why.
  const expired = await refusal("begin", { beginError: "pairing-expired" });
  assert.deepEqual([expired.status, expired.code], [410, "pairing-expired"]);
  assert.match(expired.message, /closing the pairing window or making a newer invitation/);
  // The owner approved too late.
  for (const code of ["transport-timeout", "link-client-timeout"]) {
    const late = await refusal("confirm", { confirmError: code });
    assert.equal(late.status, 410, code);
    assert.match(late.message, /did not approve in time/, code);
  }
  // Only a host that never answered is unreachable.
  const gone = await refusal("begin", { beginError: "transport-unavailable" });
  assert.deepEqual([gone.status, gone.code], [503, "transport-unavailable"]);
  assert.match(gone.message, /not reachable right now/);
  assert.deepEqual(joinErrorFor("manage", "device-revoked"), [409, "The other server revoked this connection."]);
});

test("the old account file is handed over once, then retired", (t) => {
  const root = rootFor(t);
  const transport = transportFor(t, root);
  assert.equal(transport.takeLegacyAccount?.(MAYA), null, "nothing to hand over");

  const dir = userDir(root, MAYA);
  mkdirSync(dir, { recursive: true });
  const legacy = { userId: MAYA, unsynced: false, connections: [{ connectionId: HOST_ID, label: "Studio", spaces: [] }] };
  writeFileSync(join(dir, "account.json"), JSON.stringify(legacy));
  assert.deepEqual(transport.legacyUserIds?.(), [MAYA]);
  // Reading changes nothing: the core retires it only after saving its copy.
  assert.deepEqual(transport.takeLegacyAccount?.(MAYA), legacy);
  assert.equal(existsSync(join(dir, "account.json")), true);
  transport.retireLegacyAccount?.(MAYA);
  assert.equal(existsSync(join(dir, "account.json")), false);
  assert.equal(existsSync(join(dir, "account.json.migrated")), true);
  assert.equal(transport.takeLegacyAccount?.(MAYA), null, "once");
  assert.deepEqual(transport.legacyUserIds?.(), []);
  transport.retireLegacyAccount?.(MAYA);
  assert.equal(transport.takeLegacyAccount?.(NOOR), null, "another person has none");

  // An unreadable file is left for a person to look at, not consumed.
  const noor = userDir(root, NOOR);
  mkdirSync(noor, { recursive: true });
  writeFileSync(join(noor, "account.json"), "{not json");
  assert.equal(transport.takeLegacyAccount?.(NOOR), null);
  assert.equal(existsSync(join(noor, "account.json")), true);
});
