// A stand-in transport for the core's tests: the "other server" is an HTTP
// server of the test, a ticket (`fake:<base64 json>`) carries its port, and an
// opened endpoint points straight at it with a fixed credential cookie.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import type { JoinedEndpoint, JoinedJoinAttempt, JoinedTransport, JoinedTransportConnection, JoinedTransportState } from "@polyth/plugins";

export const FAKE_COOKIE = "fake_session=proxy-secret";

interface Item {
  id: string;
  label: string;
  customLabel: string;
  port: number;
  revoked: boolean;
  /** The test's switch for a lost link: set while it is down. */
  down: boolean;
  /** Or a file that exists while the link is down. */
  downFile?: string;
  /** The other server predates the Space header: a hop in between drops it. */
  legacy?: boolean;
  hop?: { port: number; server: Server };
}

const refusal = (status: number, code: string): Error => Object.assign(new Error(code), { status, code });

export interface FakeTransport extends JoinedTransport {
  readonly items: Map<string, Map<string, Item>>;
  readonly calls: string[];
  readonly released: string[];
  readonly removed: string[];
  legacy: Map<string, Record<string, unknown>>;
  item(userId: string, id: string): Item;
  stop(): void;
}

export function fakeTransport(options: { kind?: string; serverName?: string; auth?: Record<string, string> } = {}): FakeTransport {
  const items = new Map<string, Map<string, Item>>();
  const attempts = new Map<string, { userId: string; ticket: Record<string, unknown> }>();
  const calls: string[] = [];
  const released: string[] = [];
  const removed: string[] = [];
  const legacy = new Map<string, Record<string, unknown>>();
  const of = (userId: string): Map<string, Item> => {
    let own = items.get(userId);
    if (!own) items.set(userId, own = new Map());
    return own;
  };
  const find = (userId: string, id: string): Item => {
    const item = of(userId).get(id);
    if (!item) throw refusal(404, "device-unknown");
    return item;
  };
  const parse = (input: string): Record<string, any> => {
    if (!input.startsWith("fake:")) throw refusal(400, "pairing-invalid");
    return JSON.parse(Buffer.from(input.slice(5), "base64url").toString("utf8"));
  };
  const isDown = (item: Item): boolean => item.down || Boolean(item.downFile && existsSync(item.downFile));
  /** A hop that forwards everything but the Space header, like an old transport. */
  const hopFor = async (item: Item): Promise<number> => {
    if (item.hop) return item.hop.port;
    const server = createServer((req, res) => {
      const { "x-polyth-space": _dropped, ...headers } = req.headers;
      const upstream = request({ host: "127.0.0.1", port: item.port, method: req.method, path: req.url, headers, agent: false });
      upstream.on("response", (answer) => { res.writeHead(answer.statusCode!, answer.headers); answer.pipe(res); });
      upstream.on("error", () => res.destroy());
      req.pipe(upstream);
    });
    server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => {});
      const upstream = connect(item.port, "127.0.0.1", () => {
        const lines = [`GET ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length) upstream.write(head);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    item.hop = { port: (server.address() as AddressInfo).port, server };
    return item.hop.port;
  };
  const connection = (item: Item): JoinedTransportConnection => ({ id: item.id, label: item.customLabel || item.label, revoked: item.revoked });

  const transport: FakeTransport = {
    kind: options.kind ?? "fake",
    items, calls, released, removed, legacy,
    item: find,
    accepts: (input) => input.startsWith("fake:"),
    async list(userId) {
      calls.push("list");
      return [...of(userId).values()].map(connection);
    },
    async open(userId, id): Promise<JoinedEndpoint> {
      calls.push("open");
      const item = find(userId, id);
      if (isDown(item)) throw refusal(503, "transport-unavailable");
      const port = item.legacy ? await hopFor(item) : item.port;
      return { origin: `http://127.0.0.1:${port}`, auth: options.auth ?? { cookie: FAKE_COOKIE } };
    },
    async status(userId, id): Promise<JoinedTransportState> {
      calls.push("status");
      const item = find(userId, id);
      return item.revoked ? "revoked" : isDown(item) ? "reconnecting" : "connected";
    },
    async parse(_userId, input) {
      return { label: String(parse(input).label ?? "") };
    },
    async begin(userId, input, deviceLabel): Promise<JoinedJoinAttempt> {
      calls.push(`begin:${deviceLabel}`);
      const ticket = parse(input);
      if (ticket.beginError) throw refusal(410, String(ticket.beginError));
      const attemptId = randomBytes(8).toString("hex");
      attempts.set(attemptId, { userId, ticket });
      return {
        attemptId, transport: transport.kind, step: "confirm", expiresAt: Date.now() + 60_000,
        detail: { words: "amber river stone", fingerprint: `${String(ticket.id).slice(0, 4)}…${String(ticket.id).slice(-4)}`, invitation: ticket.invitation ? "1" : "0" },
      };
    },
    async confirm(userId, attemptId) {
      const attempt = attempts.get(attemptId);
      if (!attempt || attempt.userId !== userId) throw refusal(400, "pairing-invalid");
      attempts.delete(attemptId);
      const { ticket } = attempt;
      if (ticket.confirmError) throw refusal(410, String(ticket.confirmError));
      const item: Item = { id: String(ticket.id), label: String(ticket.label), customLabel: "", port: Number(ticket.port), revoked: false, down: false, downFile: typeof ticket.downFile === "string" ? ticket.downFile : undefined, legacy: ticket.legacy === true };
      of(userId).set(item.id, item);
      return connection(item);
    },
    async cancel(userId, attemptId) {
      if (attempts.get(attemptId)?.userId === userId) attempts.delete(attemptId);
    },
    async rename(userId, id, label) {
      const item = find(userId, id);
      item.customLabel = label;
      return connection(item);
    },
    async forget(userId, id) {
      calls.push("forget");
      find(userId, id);
      of(userId).delete(id);
    },
    async release(userId) { released.push(userId); },
    async removeAccount(userId) { removed.push(userId); items.delete(userId); },
    legacyUserIds: () => [...legacy.keys()],
    takeLegacyAccount: (userId) => legacy.get(userId) ?? null,
    retireLegacyAccount(userId) { legacy.delete(userId); },
    serverName: () => options.serverName ?? "",
    stop() {
      for (const own of items.values()) for (const item of own.values()) {
        item.hop?.server.closeAllConnections();
        item.hop?.server.close();
        item.hop = undefined;
      }
    },
  };
  return transport;
}
