// An agent's own page in the Browser: an HTML file of its project, opened
// without starting a web server for it. The files come from one loopback
// listener that exists only while such a page is open. Each opened folder has a
// host name of its own that nobody can guess (`project-<random>.localhost`,
// which Chromium resolves to this machine by itself), so every folder is a
// separate origin and no other page or program can ask for its files.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

/** A page of a project: the folder it may load files from, and its path there. */
export interface ProjectPage {
  /** Real path of the folder. */
  root: string;
  /** The page inside `root`, with forward slashes. */
  path: string;
}

export interface ProjectPages {
  /** Finds `file` in the project at `cwd`; throws when it is not a page there. */
  resolve(cwd: string, file: string, root?: string): Promise<ProjectPage>;
  /** The address `owner` (one chat) opens the page at. The same folder keeps
   *  its address, and so its page storage, until the owner is gone. */
  publish(owner: string, page: ProjectPage): Promise<string>;
  /** Paths the pages at `url`'s origin asked for since `since` and did not get. */
  missing(url: string, since: number): string[];
  /** Exact origins being served now. */
  origins(): string[];
  /** Stops serving what owners that are gone opened. */
  retain(live: (owner: string) => boolean): void;
  close(): Promise<void>;
}

interface Grant {
  owner: string;
  root: string;
  missing: Array<{ path: string; at: number }>;
}

const PAGE_FILE = /\.(?:html?|xhtml|svg)$/i;
const HOST_LABEL = /^project-([0-9a-f]{32})\.localhost(?::(\d+))?$/;
const MAX_MISSING = 50;
/** Larger pages are streamed as they are. */
const MAX_BRIDGED_HTML_BYTES = 16 * 1024 * 1024;

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".xhtml": "application/xhtml+xml",
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
  ".wasm": "application/wasm", ".xml": "application/xml; charset=utf-8", ".csv": "text/csv; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
};

// `window.polyth` as Apps and chat pages have it, so such a page can be checked
// before it is saved. State lives in this origin's localStorage: it survives a
// reload and goes with the tab.
const APP_BRIDGE = `<script>(()=>{const s=localStorage,p="polyth.storage:",own=()=>Object.keys(s).filter(k=>k.startsWith(p)).map(k=>k.slice(p.length));`
  + `window.polyth={send(){},storage:{persistent:true,getItem:k=>s.getItem(p+k),setItem:(k,v)=>s.setItem(p+k,String(v)),`
  + `removeItem:k=>s.removeItem(p+k),clear(){for(const k of own())s.removeItem(p+k)},keys:own}}})()</script>`;

const withAppBridge = (html: string): string => {
  if (!/\bpolyth\s*\.\s*(?:storage|send)\b/.test(html)) return html;
  // `<` ends an attempt too, or a page full of unclosed tags is quadratic.
  const before = /<head(?:\s[^<>]*)?>/i.exec(html) ?? /<html(?:\s[^<>]*)?>/i.exec(html) ?? /<!doctype[^<>]*>/i.exec(html);
  const at = before ? before.index + before[0].length : 0;
  return html.slice(0, at) + APP_BRIDGE + html.slice(at);
};

const failure = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** The path of `target` below `folder`, or null when it is not below it. */
const below = (folder: string, target: string): string | null => {
  const path = relative(folder, target);
  return path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path) ? null : path;
};

const hidden = (path: string): boolean => path.split(/[\\/]/).some((part) => part.startsWith("."));

/** Opens the file a request names, or null: nothing outside `root` (links are
 *  followed first), nothing hidden below it, and only regular files. */
async function openBelow(root: string, target: string): Promise<{ handle: FileHandle; size: number; path: string } | null> {
  let path: string;
  try {
    path = decodeURIComponent(target.split(/[?#]/, 1)[0]!);
  } catch {
    return null;
  }
  if (/[\\\0]/.test(path) || hidden(path)) return null;
  const wanted = join(root, ...path.split("/").filter(Boolean));
  for (const candidate of [wanted, join(wanted, "index.html")]) {
    try {
      const real = await realpath(candidate);
      const inside = below(root, real);
      if (inside === null ? real !== root : hidden(inside)) return null;
      // Before opening: a pipe or a device would block or have side effects.
      if (!(await stat(real)).isFile()) continue;
      const handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const info = await handle.stat();
      if (info.isFile()) return { handle, size: info.size, path: real };
      await handle.close();
    } catch { /* not there, or not readable */ }
  }
  return null;
}

/** One `Range: bytes=…` against a file of `size` bytes: the part, `null` for
 *  the whole file, or `"unsatisfiable"`. */
function byteRange(header: string | undefined, size: number): { start: number; end: number } | null | "unsatisfiable" {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start > end || start >= size ? "unsatisfiable" : { start, end };
}

const closedMeanwhile = (): Error => failure("aborted", "The Browser tab was closed before its page opened");

export function createProjectPages(now: () => number = Date.now): ProjectPages {
  const grants = new Map<string, Grant>();
  let server: Server | undefined;
  let listening: Promise<number> | undefined;
  let port: number | undefined;

  const grantOf = (host: string | undefined): Grant | undefined => {
    const match = HOST_LABEL.exec(host?.toLowerCase() ?? "");
    return match && Number(match[2]) === port ? grants.get(match[1]!) : undefined;
  };

  const respond = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const grant = grantOf(req.headers.host);
    // No answer at all without the exact host name: a port scan or a page that
    // rebinds its own name here does not learn that anything is served.
    if (!grant) { req.socket.destroy(); return; }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    // The host name reaches servers the page talks to (`Origin`); other sites
    // still cannot load these files with it.
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { Allow: "GET, HEAD" }).end(); return; }
    const target = req.url ?? "/";
    const file = await openBelow(grant.root, target);
    if (!file) {
      const path = target.split(/[?#]/, 1)[0]!;
      // Chromium asks for this one by itself.
      if (path !== "/favicon.ico") grant.missing = [...grant.missing, { path, at: now() }].slice(-MAX_MISSING);
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
      return;
    }
    try {
      const type = TYPES[extname(file.path).toLowerCase()] ?? "application/octet-stream";
      res.setHeader("Content-Type", type);
      if (type.startsWith("text/html") && file.size <= MAX_BRIDGED_HTML_BYTES) {
        const body = Buffer.from(withAppBridge(await file.handle.readFile("utf8")));
        res.writeHead(200, { "Content-Length": body.length }).end(req.method === "HEAD" ? undefined : body);
        return;
      }
      res.setHeader("Accept-Ranges", "bytes");
      const range = byteRange(req.headers.range, file.size);
      if (range === "unsatisfiable") { res.writeHead(416, { "Content-Range": `bytes */${file.size}` }).end(); return; }
      const length = range ? range.end - range.start + 1 : file.size;
      res.writeHead(range ? 206 : 200, {
        "Content-Length": length,
        ...(range ? { "Content-Range": `bytes ${range.start}-${range.end}/${file.size}` } : {}),
      });
      if (req.method === "HEAD" || length === 0) { res.end(); return; }
      await pipeline(file.handle.createReadStream({ autoClose: false, ...(range ?? {}) }), res);
    } finally {
      await file.handle.close().catch(() => undefined);
    }
  };

  const listen = (): Promise<number> => {
    if (listening) return listening;
    const starting = new Promise<number>((ready, reject) => {
      const next = createServer((req, res) => { void respond(req, res).catch(() => { res.destroy(); }); });
      next.on("clientError", (_error, socket) => { socket.destroy(); });
      next.once("error", (error) => {
        if (listening === starting) listening = undefined;
        reject(error);
      });
      next.listen(0, "127.0.0.1", () => {
        if (listening !== starting) {
          next.close();
          reject(closedMeanwhile());
          return;
        }
        next.unref();
        server = next;
        port = (next.address() as AddressInfo).port;
        ready(port);
      });
    });
    return listening = starting;
  };

  const stop = async (): Promise<void> => {
    const active = server;
    server = undefined;
    listening = undefined;
    port = undefined;
    if (!active) return;
    const closed = new Promise<void>((done) => { active.close(() => done()); });
    active.closeAllConnections();
    await closed;
  };

  return {
    async resolve(cwd, file, folder) {
      const project = await realpath(cwd).catch(() => {
        throw failure("not-found", "This project's folder is not on the Polyth host, so its files cannot be opened here");
      });
      const target = await realpath(resolve(project, file)).catch(() => {
        throw failure("not-found", `No file ${file} in this project`);
      });
      if (below(project, target) === null) {
        throw failure("invalid-input", `${file} is outside this project; the Browser opens files of the project only. Write the page inside it, for example under .scratch/`);
      }
      if (!PAGE_FILE.test(target)) throw failure("invalid-input", "file must be a page: .html, .htm, .xhtml or .svg");
      if (!(await stat(target)).isFile()) throw failure("invalid-input", `${file} is not a file`);
      if (folder === undefined) return { root: dirname(target), path: relative(dirname(target), target) };
      const root = await realpath(resolve(project, folder)).catch(() => {
        throw failure("not-found", `No folder ${folder} in this project`);
      });
      if (root !== project && below(project, root) === null) throw failure("invalid-input", `${folder} is outside this project`);
      const path = below(root, target);
      if (path === null) throw failure("invalid-input", `root ${folder} does not contain ${file}`);
      if (hidden(path)) throw failure("invalid-input", `${file} is in a hidden folder of ${folder}; leave root out or name a folder inside it`);
      return { root, path: path.split(sep).join("/") };
    },
    async publish(owner, page) {
      let token = [...grants].find(([, grant]) => grant.owner === owner && grant.root === page.root)?.[0];
      if (!token) {
        token = randomBytes(16).toString("hex");
        // Before waiting for the listener, so that another chat closing its
        // last page does not stop it as unused meanwhile.
        grants.set(token, { owner, root: page.root, missing: [] });
      }
      const at = await listen().catch((error: unknown) => { grants.delete(token); throw error; });
      if (!grants.has(token)) {
        if (!grants.size) void stop();
        throw closedMeanwhile();
      }
      return `http://project-${token}.localhost:${at}/${page.path.split("/").map(encodeURIComponent).join("/")}`;
    },
    missing(url, since) {
      let host: string;
      try { host = new URL(url).host; } catch { return []; }
      return [...new Set((grantOf(host)?.missing ?? []).filter((entry) => entry.at >= since).map((entry) => entry.path))];
    },
    origins: () => port === undefined ? [] : [...grants.keys()].map((token) => `http://project-${token}.localhost:${port}`),
    retain(live) {
      for (const [token, grant] of grants) if (!live(grant.owner)) grants.delete(token);
      if (!grants.size) void stop();
    },
    async close() {
      grants.clear();
      await stop();
    },
  };
}
