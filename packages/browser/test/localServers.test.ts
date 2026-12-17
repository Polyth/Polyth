// Finding the web servers that run on the host: parsing the listening-port
// tables, and telling a web server from any other open port.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from "node:net";
import { once } from "node:events";
import {
  createLocalServerFinder,
  htmlTitle,
  parseLsofListen,
  parseNetstatListen,
  parseProcNetTcp,
  probeLocalServer,
} from "../src/localServers.ts";

test("/proc/net/tcp: listening loopback and wildcard ports, IPv4 preferred", () => {
  const table = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:1130 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 1 1 0000000000000000 100 0 0 10 0", // 127.0.0.1:4400
    "   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1 0000000000000000 100 0 0 10 0", // 0.0.0.0:3000
    "   2: 0A00000A:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 3 1 0000000000000000 100 0 0 10 0", // 10.0.0.10:8080, one interface only
    "   3: 0100007F:C350 0100007F:1130 01 00000000:00000000 00:00000000 00000000  1001        0 4 1 0000000000000000 20 4 30 10 -1", // an established connection
    "   0: 00000000000000000000000000000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 5 1 0000000000000000 100 0 0 10 0", // [::]:5173
    "   1: 00000000000000000000000001000000:2328 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 6 1 0000000000000000 100 0 0 10 0", // [::1]:9000
    "   2: 00000000000000000000000000000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 7 1 0000000000000000 100 0 0 10 0", // [::]:3000, twin of the IPv4 one
    "   3: 0000000000000000FFFF00000100007F:1F91 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 8 1 0000000000000000 100 0 0 10 0", // ::ffff:127.0.0.1:8081
  ].join("\n");
  assert.deepEqual(parseProcNetTcp(table), [
    { port: 3000, host: "127.0.0.1" },
    { port: 4400, host: "127.0.0.1" },
    { port: 5173, host: "::1" },
    { port: 8081, host: "127.0.0.1" },
    { port: 9000, host: "::1" },
  ]);
});

test("lsof and netstat listings", () => {
  const lsof = [
    "COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
    "node    10001 dev    23u  IPv6 0xabc      0t0  TCP *:5173 (LISTEN)",
    "node    10002 dev    24u  IPv4 0xabd      0t0  TCP 127.0.0.1:4400 (LISTEN)",
    "ruby    10003 dev    10u  IPv6 0xabe      0t0  TCP [::1]:3000 (LISTEN)",
    "sshd    10004 root    3u  IPv4 0xabf      0t0  TCP 192.168.1.20:2222 (LISTEN)",
    "node    10005 dev    25u  IPv4 0xac0      0t0  TCP 127.0.0.1:52000->127.0.0.1:4400 (ESTABLISHED)",
  ].join("\n");
  assert.deepEqual(parseLsofListen(lsof), [
    { port: 3000, host: "::1" },
    { port: 4400, host: "127.0.0.1" },
    { port: 5173, host: "127.0.0.1" },
  ]);

  const netstat = [
    "Active Connections",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1100",
    "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4242",
    "  TCP    192.168.1.20:139       0.0.0.0:0              LISTENING       4",
    "  TCP    127.0.0.1:5173         127.0.0.1:50111        ESTABLISHED     4242",
    "  TCP    [::1]:8000             [::]:0                 LISTENING       777",
  ].join("\r\n");
  assert.deepEqual(parseNetstatListen(netstat), [
    { port: 135, host: "127.0.0.1" },
    { port: 5173, host: "127.0.0.1" },
    { port: 8000, host: "::1" },
  ]);
});

test("a page title is read as plain text", () => {
  assert.equal(htmlTitle("<html><head><TITLE lang=en>\n  Sign In &amp; Go &#8211; Jellyseerr\t</title>"), "Sign In & Go – Jellyseerr");
  assert.equal(htmlTitle("<title><b>bold</b></title>"), "<b>bold</b>", "markup stays text; the UI renders it as text");
  assert.equal(htmlTitle("<p>no title here</p>"), "");
  assert.equal(htmlTitle(`<title>${"x".repeat(500)}</title>`).length, 120);
});

async function listen(server: HttpServer | TcpServer): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

test("a web server is recognised and named; other open ports are not servers to list", async (t) => {
  const plain = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Grafana</title><p>hi</p>");
  });
  const redirecting = createHttpServer((req, res) => {
    if (req.url === "/login") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>Sign In</title>");
    } else {
      res.writeHead(302, { location: "/login" });
      res.end();
    }
  });
  let outsideHits = 0;
  const outside = createHttpServer((_req, res) => {
    outsideHits += 1;
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>Elsewhere</title>");
  });
  const leaving = createHttpServer((_req, res) => {
    res.writeHead(302, { location: `http://localhost:${outsidePort}/` });
    res.end();
  });
  const api = createHttpServer((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  // Speaks a protocol of its own and never answers HTTP.
  const database = createTcpServer((socket) => {
    socket.on("error", () => {});
    socket.resume();
    socket.write("\u0000\u0001binary-greeting");
  });
  const servers = [plain, redirecting, outside, leaving, api, database];
  t.after(() => { for (const server of servers) server.close(); });

  const plainPort = await listen(plain);
  const redirectingPort = await listen(redirecting);
  const outsidePort = await listen(outside);
  const leavingPort = await listen(leaving);
  const apiPort = await listen(api);
  const databasePort = await listen(database);

  assert.deepEqual(await probeLocalServer({ port: plainPort, host: "127.0.0.1" }), {
    port: plainPort, url: `http://localhost:${plainPort}/`, title: "Grafana",
  });
  assert.equal((await probeLocalServer({ port: redirectingPort, host: "127.0.0.1" }))?.title, "Sign In");
  // A redirect to another server is not followed: the probe only ever talks to the port it was given.
  assert.deepEqual(await probeLocalServer({ port: leavingPort, host: "127.0.0.1" }), {
    port: leavingPort, url: `http://localhost:${leavingPort}/`, title: "",
  });
  assert.equal(outsideHits, 0);
  assert.equal((await probeLocalServer({ port: apiPort, host: "127.0.0.1" }))?.title, "", "an HTTP API is a server without a title");
  assert.equal(await probeLocalServer({ port: databasePort, host: "127.0.0.1" }), null);

  database.close();
  await once(database, "close");
  assert.equal(await probeLocalServer({ port: databasePort, host: "127.0.0.1" }), null, "a closed port is not a server");
});

test("the finder lists web servers by port and scans once for quick repeats", async () => {
  let scans = 0;
  let clock = 0;
  const finder = createLocalServerFinder({
    now: () => clock,
    ports: async () => {
      scans += 1;
      return [{ port: 9100, host: "127.0.0.1" }, { port: 3000, host: "127.0.0.1" }, { port: 5432, host: "127.0.0.1" }];
    },
    probe: async ({ port }) => (port === 5432 ? null : { port, url: `http://localhost:${port}/`, title: `App ${port}` }),
  });

  const [first, second] = await Promise.all([finder.list(), finder.list()]);
  assert.deepEqual(first.map((server) => server.port), [3000, 9100]);
  assert.equal(second, first);
  await finder.list();
  assert.equal(scans, 1);

  clock += 60_000;
  await finder.list();
  assert.equal(scans, 2, "a later look scans again");
});
