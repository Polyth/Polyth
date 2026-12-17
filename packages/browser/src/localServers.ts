// Web servers running on the machine that hosts Polyth, for the Browser start
// page. The Browser runs on that same machine, so `localhost:PORT` there is
// exactly what the person can open and see from any device.
//
// Two steps: ask the operating system which TCP ports are listening on a
// loopback or wildcard address, then ask each of them for `/` over plain HTTP.
// A port that answers HTTP is a web server; its page title names it. Nothing a
// caller sends chooses a target: the ports come from the kernel and the host
// is always loopback.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { request } from "node:http";

export interface BrowserLocalServer {
  port: number;
  /** What to open in the Browser. */
  url: string;
  /** The page title, when the server sent one. */
  title: string;
}

export interface ListeningPort {
  port: number;
  /** Loopback address that reaches it: `127.0.0.1`, or `::1` for an IPv6-only listener. */
  host: "127.0.0.1" | "::1";
}

const MAX_PORTS = 96;
const PROBE_CONCURRENCY = 12;
const PROBE_TIMEOUT_MS = 900;
const MAX_HTML_BYTES = 64 * 1024;
const MAX_REDIRECTS = 2;
const CACHE_MS = 4_000;

type Reach = "v4" | "v6" | null;

/** Which loopback family reaches a listener bound to `address`; null when it
 *  is bound to one external interface only. */
function reachOf(address: string): Reach {
  const bare = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (bare === "*" || bare === "0.0.0.0") return "v4";
  if (/^127\./.test(bare)) return "v4";
  if (bare === "::" || bare === "::1") return "v6";
  const mapped = bare.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
  if (mapped) return reachOf(mapped);
  return null;
}

function collect(found: Array<{ address: string; port: number }>): ListeningPort[] {
  const ports = new Map<number, ListeningPort["host"]>();
  for (const { address, port } of found) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
    const reach = reachOf(address);
    if (!reach) continue;
    // IPv4 loopback is preferred when a port listens on both families; the
    // probe tries the other family when the first does not answer HTTP.
    if (reach === "v4" || !ports.has(port)) ports.set(port, reach === "v4" ? "127.0.0.1" : "::1");
  }
  return [...ports].map(([port, host]) => ({ port, host })).sort((a, b) => a.port - b.port);
}

/** `/proc/net/tcp` and `/proc/net/tcp6`: `sl local_address rem_address st …`,
 *  addresses in kernel hex, state `0A` = LISTEN. */
export function parseProcNetTcp(text: string): ListeningPort[] {
  const found: Array<{ address: string; port: number }> = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4 || fields[3] !== "0A") continue;
    const [hex, portHex] = (fields[1] ?? "").toLowerCase().split(":");
    if (!hex || !portHex) continue;
    const port = Number.parseInt(portHex, 16);
    if (hex.length === 8) {
      // Little-endian IPv4.
      const bytes = hex.match(/../g)!.map((pair) => Number.parseInt(pair, 16)).reverse();
      found.push({ address: bytes.join("."), port });
    } else if (hex.length === 32) {
      // Four 32-bit words, each little-endian.
      const bytes = hex.match(/.{8}/g)!.flatMap((word) => word.match(/../g)!.reverse());
      if (bytes.every((byte) => byte === "00")) found.push({ address: "::", port });
      else if (bytes.slice(0, 15).every((byte) => byte === "00") && bytes[15] === "01") found.push({ address: "::1", port });
      else if (bytes.slice(0, 10).every((byte) => byte === "00") && bytes[10] === "ff" && bytes[11] === "ff") {
        found.push({ address: bytes.slice(12).map((byte) => Number.parseInt(byte, 16)).join("."), port });
      }
    }
  }
  return collect(found);
}

/** `lsof -nP -iTCP -sTCP:LISTEN`: `… TCP *:3000 (LISTEN)`, `… TCP [::1]:5173 (LISTEN)`. */
export function parseLsofListen(text: string): ListeningPort[] {
  const found: Array<{ address: string; port: number }> = [];
  for (const line of text.split("\n")) {
    const match = line.match(/\sTCP\s+(\S+):(\d+)\s+\(LISTEN\)/);
    if (match) found.push({ address: match[1]!, port: Number(match[2]) });
  }
  return collect(found);
}

/** `netstat -ano -p TCP`: `TCP    0.0.0.0:135    0.0.0.0:0    LISTENING    1234`. */
export function parseNetstatListen(text: string): ListeningPort[] {
  const found: Array<{ address: string; port: number }> = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING/i);
    if (match) found.push({ address: match[1]!, port: Number(match[2]) });
  }
  return collect(found);
}

const run = (command: string, args: string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile(command, args, { timeout: 3_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (_error, stdout) => {
      // lsof exits 1 when some files could not be read and still prints the rest.
      resolve(typeof stdout === "string" ? stdout : "");
    });
  });

export async function listListeningPorts(platform: NodeJS.Platform = process.platform): Promise<ListeningPort[]> {
  if (platform === "linux") {
    const tables = await Promise.all(
      ["/proc/net/tcp", "/proc/net/tcp6"].map((file) => readFile(file, "utf8").catch(() => "")),
    );
    // One pass over both tables, so an IPv4 listener wins over its IPv6 twin.
    return parseProcNetTcp(tables.join("\n"));
  }
  if (platform === "darwin") return parseLsofListen(await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]));
  if (platform === "win32") return parseNetstatListen(await run("netstat", ["-ano", "-p", "TCP"]));
  return [];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

/** The text of the first `<title>`, as plain text. */
export function htmlTitle(html: string): string {
  const raw = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] ?? "";
  return raw
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      const lower = name.toLowerCase();
      if (lower.startsWith("#")) {
        const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
        return Number.isInteger(code) && code > 31 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
      }
      return ENTITIES[lower] ?? whole;
    })
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

interface Answer {
  /** The server spoke HTTP. */
  http: boolean;
  title: string;
}

function ask(host: string, port: number, path: string, redirects: number): Promise<Answer> {
  return new Promise((resolve) => {
    let settled = false;
    let responded = false;
    const finish = (answer: Answer) => {
      if (settled) return;
      settled = true;
      resolve(answer);
    };
    const req = request(
      {
        host,
        port,
        path,
        method: "GET",
        timeout: PROBE_TIMEOUT_MS,
        agent: false,
        headers: { host: `localhost:${port}`, accept: "text/html,*/*;q=0.5", connection: "close" },
      },
      (res) => {
        responded = true;
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && typeof location === "string" && redirects > 0) {
          // Follow only a redirect that stays on this very server (a login page, a base path).
          let next: URL | null = null;
          try {
            next = new URL(location, `http://localhost:${port}${path}`);
          } catch {
            next = null;
          }
          res.destroy();
          if (next && next.protocol === "http:" && next.hostname === "localhost" && Number(next.port || 80) === port) {
            ask(host, port, `${next.pathname}${next.search}`, redirects - 1).then(
              (answer) => finish({ http: true, title: answer.title }),
            );
          } else {
            finish({ http: true, title: "" });
          }
          return;
        }
        if (!/html/i.test(String(res.headers["content-type"] ?? ""))) {
          res.destroy();
          finish({ http: true, title: "" });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        const done = () => finish({ http: true, title: htmlTitle(Buffer.concat(chunks).toString("utf8")) });
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size >= MAX_HTML_BYTES || /<\/title\s*>/i.test(Buffer.concat(chunks).toString("latin1"))) {
            done();
            res.destroy();
          }
        });
        res.on("end", done);
        res.on("error", done);
        res.on("close", done);
      },
    );
    // The whole exchange is bounded, not only the idle socket: a server that
    // trickles bytes cannot hold the probe open.
    const deadline = setTimeout(() => {
      req.destroy();
      finish({ http: responded, title: "" });
    }, PROBE_TIMEOUT_MS * 2);
    deadline.unref?.();
    req.on("timeout", () => req.destroy());
    req.on("error", () => finish({ http: false, title: "" }));
    req.on("close", () => {
      clearTimeout(deadline);
      // A response that arrived settles through its own path (body, redirect).
      if (!responded) finish({ http: false, title: "" });
    });
    req.end();
  });
}

/** Ask one listening port whether it is a web server. null when it is not. */
export async function probeLocalServer(listening: ListeningPort): Promise<BrowserLocalServer | null> {
  let answer = await ask(listening.host, listening.port, "/", MAX_REDIRECTS);
  if (!answer.http) {
    answer = await ask(listening.host === "::1" ? "127.0.0.1" : "::1", listening.port, "/", MAX_REDIRECTS);
  }
  if (!answer.http) return null;
  return { port: listening.port, url: `http://localhost:${listening.port}/`, title: answer.title };
}

export interface LocalServerFinder {
  list(): Promise<BrowserLocalServer[]>;
}

/** One shared, briefly cached scan: several open Browser windows and quick
 *  repeated clicks cost a single pass over the host's ports. */
export function createLocalServerFinder(opts: {
  ports?: () => Promise<ListeningPort[]>;
  probe?: (listening: ListeningPort) => Promise<BrowserLocalServer | null>;
  now?: () => number;
} = {}): LocalServerFinder {
  const ports = opts.ports ?? (() => listListeningPorts());
  const probe = opts.probe ?? probeLocalServer;
  const now = opts.now ?? Date.now;
  let cached: { at: number; servers: BrowserLocalServer[] } | null = null;
  let running: Promise<BrowserLocalServer[]> | null = null;

  const scan = async (): Promise<BrowserLocalServer[]> => {
    const queue = (await ports()).slice(0, MAX_PORTS);
    const servers: BrowserLocalServer[] = [];
    let next = 0;
    const worker = async () => {
      while (next < queue.length) {
        const listening = queue[next++]!;
        const server = await probe(listening).catch(() => null);
        if (server) servers.push(server);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, queue.length) }, worker));
    return servers.sort((a, b) => a.port - b.port);
  };

  return {
    list() {
      if (cached && now() - cached.at < CACHE_MS) return Promise.resolve(cached.servers);
      running ??= scan()
        .then((servers) => {
          cached = { at: now(), servers };
          return servers;
        })
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
}
