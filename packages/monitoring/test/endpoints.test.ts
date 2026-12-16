import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { EndpointCheck, EndpointResult } from "../src/contracts.ts";
import { ENDPOINT_LIMIT } from "../src/contracts.ts";
import { checkEndpoint, createEndpointMonitor, describeEndpoint, isPublicAddress, parseEndpoints, validEndpointId } from "../src/endpoints.ts";

const web = (over: Partial<EndpointCheck> = {}): EndpointCheck => ({ id: "shop", name: "Shop", kind: "http", target: "https://shop.example/health", enabled: true, ...over });
const throws = (fn: () => unknown, code: string) => assert.throws(fn, (err: Error & { code?: string }) => err.code === code);

test("validEndpointId", () => {
  assert.ok(validEndpointId("a-1"));
  for (const bad of ["", "A", "a_b", "x".repeat(41), 5, undefined]) assert.equal(validEndpointId(bad), false);
});

test("parseEndpoints validates input", () => {
  throws(() => parseEndpoints("x", [], "public"), "invalid-input");
  throws(() => parseEndpoints([web({ id: "Bad id" })], [], "public"), "invalid-input");
  throws(() => parseEndpoints([web(), web()], [], "public"), "invalid-input");
  throws(() => parseEndpoints([web({ target: "https://u:p@shop.example/" })], [], "public"), "invalid-input");
  throws(() => parseEndpoints([web({ target: "ftp://shop.example/" })], [], "public"), "invalid-input");
  throws(() => parseEndpoints([web({ name: "  " })], [], "public"), "invalid-input");
  throws(() => parseEndpoints([{ ...web(), kind: "tcp", target: "db.example:70000" }], [], "public"), "invalid-input");
  throws(() => parseEndpoints([{ ...web(), kind: "tcp", target: "db.example" }], [], "public"), "invalid-input");
  throws(() => parseEndpoints([web({ slowMs: 5 })], [], "public"), "invalid-input");
  throws(() => parseEndpoints([web({ expectStatus: 99 })], [], "public"), "invalid-input");
  const many = Array.from({ length: ENDPOINT_LIMIT + 1 }, (_, i) => web({ id: `e${i}` }));
  throws(() => parseEndpoints(many, [], "public"), "invalid-input");
});

test("parseEndpoints keeps valid optional fields, drops unknown and http-only fields for tcp", () => {
  const [full] = parseEndpoints([{ ...web({ name: " Shop ", expectStatus: 204, expectText: "ok", slowMs: 500, certDays: 30 }), junk: 1 }], [], "public");
  assert.deepEqual(full, { id: "shop", name: "Shop", kind: "http", target: "https://shop.example/health", enabled: true, expectStatus: 204, expectText: "ok", slowMs: 500, certDays: 30, network: "public" });
  const [tcp] = parseEndpoints([{ id: "db", name: "DB", kind: "tcp", target: "db.example:5432", enabled: false, expectStatus: 200, expectText: "x", certDays: 3, slowMs: 200 }], [], "public");
  assert.deepEqual(tcp, { id: "db", name: "DB", kind: "tcp", target: "db.example:5432", enabled: false, slowMs: 200, network: "public" });
  assert.equal(parseEndpoints([{ id: "v6", name: "v6", kind: "tcp", target: "[2606:4700::1111]:443", enabled: true }], [], "public").length, 1);
});

test("network is carried over only for an unchanged id, kind and target", () => {
  const stored = web({ target: "http://10.0.0.5/", network: "any" });
  assert.equal(parseEndpoints([{ ...stored, network: "public" }], [stored], "any")[0]!.network, "any");
  const retarget = web({ target: "http://10.0.0.6/" });
  throws(() => parseEndpoints([retarget], [stored], "public"), "forbidden");
  assert.equal(parseEndpoints([{ ...retarget, network: "any" }], [stored], "any")[0]!.network, "any");
  const fresh = web({ target: "https://other.example/" });
  assert.equal(parseEndpoints([{ ...fresh, network: "any" }], [stored], "public")[0]!.network, "public");
});

test("a public owner level refuses private literals and localhost", () => {
  for (const target of ["http://127.0.0.1/", "http://[::1]/", "http://localhost:3000/", "http://a.localhost/", "http://192.168.1.1/", "http://[::ffff:10.0.0.1]/"]) {
    throws(() => parseEndpoints([web({ target })], [], "public"), "forbidden");
  }
  throws(() => parseEndpoints([{ id: "db", name: "DB", kind: "tcp", target: "10.1.2.3:22", enabled: true }], [], "public"), "forbidden");
  assert.equal(parseEndpoints([web({ target: "http://127.0.0.1/" })], [], "any")[0]!.network, "any");
});

test("isPublicAddress", () => {
  const no = ["127.0.0.1", "0.0.0.0", "::1", "::", "10.1.1.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "fc00::1", "fd12::1", "169.254.1.1", "fe80::1", "100.64.1.1",
    "192.0.0.5", "198.18.0.1", "198.19.255.255", "224.0.0.1", "ff02::1", "240.0.0.1", "255.255.255.255", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "64:ff9b::1.2.3.4", "nope", ""];
  for (const ip of no) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPublicAddress(ip), true, ip);
});

const listen = (server: net.Server): Promise<number> => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));

async function httpServer(t: { after: (fn: () => void) => void }, handler: http.RequestListener) {
  const server = http.createServer(handler);
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  const port = await listen(server);
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return port;
}

test("http checks", async (t) => {
  let agent = "";
  const port = await httpServer(t, (req, res) => {
    agent = String(req.headers["user-agent"]);
    if (req.url === "/500") { res.statusCode = 500; res.end("bad"); }
    else if (req.url === "/redirect") { res.statusCode = 302; res.setHeader("location", "/500"); res.end(); }
    else if (req.url === "/slow") setTimeout(() => res.end("late"), 60);
    else res.end("hello world");
  });
  const base = `http://127.0.0.1:${port}`;
  const local = (path: string, over: Partial<EndpointCheck> = {}) => web({ target: base + path, network: "any", ...over });

  const up = await checkEndpoint(local("/"));
  assert.equal(up.state, "up");
  assert.equal(up.status, 200);
  assert.ok(typeof up.latencyMs === "number" && up.latencyMs >= 0);
  assert.equal(agent, "Polyth-Monitoring");

  const bad = await checkEndpoint(local("/500"));
  assert.deepEqual([bad.state, bad.reason, bad.status], ["down", "status 500", 500]);
  assert.equal((await checkEndpoint(local("/500", { expectStatus: 500 }))).state, "up");
  assert.equal((await checkEndpoint(local("/", { expectStatus: 204 }))).reason, "status 200");

  assert.equal((await checkEndpoint(local("/", { expectText: "hello" }))).state, "up");
  const missing = await checkEndpoint(local("/", { expectText: "absent" }));
  assert.deepEqual([missing.state, missing.reason], ["down", "text missing"]);

  const redirect = await checkEndpoint(local("/redirect"));
  assert.deepEqual([redirect.state, redirect.status], ["up", 302]);

  const slow = await checkEndpoint(local("/slow", { slowMs: 1 }));
  assert.deepEqual([slow.state, slow.reason], ["slow", "slow"]);
  assert.equal((await checkEndpoint(local("/slow", { slowMs: 60_000 }))).state, "up");

  const publicCheck = await checkEndpoint(local("/", { network: "public" }));
  assert.deepEqual([publicCheck.state, publicCheck.reason], ["down", "blocked"]);
  const unset = await checkEndpoint(local("/", { network: undefined }));
  assert.equal(unset.reason, "blocked");
});

test("a DNS name resolving to a private address is blocked by the pinned lookup", async () => {
  const fake = ((_host: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
    if (options?.all) cb(null, [{ address: "10.0.0.5", family: 4 }]); else cb(null, "10.0.0.5", 4);
  }) as unknown as typeof import("node:dns").lookup;
  const result = await checkEndpoint(web({ target: "http://rebind.example:9/", network: "public" }), { lookup: fake });
  assert.deepEqual([result.state, result.reason], ["down", "blocked"]);
  const tcp = await checkEndpoint({ id: "t", name: "T", kind: "tcp", target: "rebind.example:9", enabled: true, network: "public" }, { lookup: fake });
  assert.equal(tcp.reason, "blocked");
  const missing = ((_h: string, _o: unknown, cb: (...args: unknown[]) => void) => cb(Object.assign(new Error("nx"), { code: "ENOTFOUND" }))) as unknown as typeof import("node:dns").lookup;
  assert.equal((await checkEndpoint(web({ target: "http://nx.example/", network: "public" }), { lookup: missing })).reason, "dns");
});

test("a server that never answers times out", async (t) => {
  const port = await httpServer(t, () => {});
  const result = await checkEndpoint(web({ target: `http://127.0.0.1:${port}/`, network: "any" }), { timeoutMs: 300 });
  assert.deepEqual([result.state, result.reason], ["down", "timeout"]);
});

test("tcp checks", async (t) => {
  const server = net.createServer((socket) => socket.end());
  const port = await listen(server);
  t.after(() => server.close());
  const tcp = (p: number): EndpointCheck => ({ id: "db", name: "DB", kind: "tcp", target: `127.0.0.1:${p}`, enabled: true, network: "any" });
  const up = await checkEndpoint(tcp(port));
  assert.equal(up.state, "up");
  assert.ok(up.latencyMs !== undefined);
  const closed = net.createServer();
  const closedPort = await listen(closed);
  await new Promise((resolve) => closed.close(resolve));
  const refused = await checkEndpoint(tcp(closedPort));
  assert.deepEqual([refused.state, refused.reason], ["down", "refused"]);
  assert.equal((await checkEndpoint({ ...tcp(port), network: "public" })).reason, "blocked");
});

test("describeEndpoint", () => {
  const check = web();
  const base = { id: "shop", checkedAt: 1_000_000 };
  assert.equal(describeEndpoint(check, undefined), "Shop (https://shop.example/health): not checked yet");
  assert.equal(describeEndpoint(check, { ...base, state: "down", reason: "status 503" }), "Shop (https://shop.example/health): status 503");
  assert.equal(describeEndpoint(check, { ...base, state: "up", latencyMs: 120 }), "Shop (https://shop.example/health): up, 120 ms");
  assert.equal(describeEndpoint(check, { ...base, state: "slow", latencyMs: 2300, reason: "slow" }), "Shop (https://shop.example/health): slow, 2300 ms");
  assert.equal(describeEndpoint(check, { ...base, state: "cert", reason: "certificate", certExpiresAt: 1_000_000 + 5 * 86_400_000 }), "Shop (https://shop.example/health): certificate expires in 5 days");
});

test("endpoint monitor caches, retargets, caps concurrency and dedupes", async () => {
  let clock = 0;
  const calls: string[] = [];
  let live = 0, peak = 0;
  const gates: (() => void)[] = [];
  const check = async (c: EndpointCheck): Promise<EndpointResult> => {
    calls.push(c.id + c.target);
    live++; peak = Math.max(peak, live);
    await new Promise<void>((resolve) => gates.push(resolve));
    live--;
    return { id: c.id, checkedAt: clock, state: "up" };
  };
  const open = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); while (gates.length) { gates.shift()!(); for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); } };
  const monitor = createEndpointMonitor({ check, now: () => clock, maxAgeMs: 1000, concurrency: 2 });
  const checks = ["a", "b", "c", "d"].map((id) => web({ id, target: `tcp://${id}`, kind: "tcp" }));
  checks[3]!.enabled = false;
  assert.deepEqual(monitor.results("k", checks), []);

  const first = monitor.refresh("k", checks);
  const twin = monitor.refresh("k", checks);
  await open();
  const done = await first;
  assert.deepEqual((await twin).map((r) => r.id), ["a", "b", "c"]);
  assert.deepEqual(done.map((r) => r.id), ["a", "b", "c"]);
  assert.equal(calls.length, 3, "in-flight dedupe and disabled skipped");
  assert.ok(peak <= 2, `peak ${peak}`);

  clock = 500;
  const reuse = monitor.refresh("k", checks);
  await open();
  await reuse;
  assert.equal(calls.length, 3, "fresh results reused");
  clock = 2000;
  const again = monitor.refresh("k", checks);
  await open();
  await again;
  assert.equal(calls.length, 6, "stale results re-checked");

  const moved = [{ ...checks[0]!, target: "tcp://elsewhere" }];
  assert.deepEqual(monitor.results("k", moved), [], "retarget hides the old result");
  assert.equal(monitor.results("k", checks).length, 3);
  assert.deepEqual(monitor.results("other", checks), []);
  monitor.forget("k");
  assert.deepEqual(monitor.results("k", checks), []);
  const once = monitor.refresh("k", checks);
  await open();
  await once;
  monitor.clear();
  assert.deepEqual(monitor.results("k", checks), []);
});
