// Requests this server makes to itself as somebody it already knows. They go
// through the whole HTTP handler, so each route's own checks decide, and no
// authority is made here. There are two kinds: what a person allows, done with
// the sign-in of the very request that allowed it, and a read for the person a
// turn acts for, which the handler refuses to let do more than `GET`.
import { IncomingMessage, ServerResponse, type IncomingHttpHeaders } from "node:http";
import { Socket } from "node:net";
import type { RequestAs, RequestIngress } from "@polyth/contracts";
import type { HttpHandler } from "./httpCore.ts";

/** Headers that describe one body or one answer, not who asks. */
const PER_REQUEST = /^(?:content-.+|transfer-encoding|accept-encoding|expect|if-.+|range|connection|upgrade)$/;

const requestAs = (
  handler: HttpHandler,
  ingress: RequestIngress,
  headers: IncomingHttpHeaders,
  remoteAddress?: string,
): RequestAs => (method, path, body) => new Promise((resolve, reject) => {
  // Its own stand-in: ending this request must never touch the real connection.
  const socket = new Socket();
  Object.defineProperty(socket, "remoteAddress", { value: remoteAddress });
  const req = new IncomingMessage(socket);
  const payload = body && Buffer.from(JSON.stringify(body));
  Object.assign(req, { method, url: path, complete: true });
  req.headers = {
    ...headers,
    ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
  };
  if (payload) req.push(payload);
  req.push(null);

  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  let ended = false;
  const take = (chunk: unknown): void => {
    if (typeof chunk === "string" || chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk as Uint8Array));
  };
  Object.defineProperty(res, "writableEnded", { get: () => ended });
  res.write = ((chunk: unknown) => { take(chunk); return true; }) as typeof res.write;
  res.end = ((chunk?: unknown) => {
    take(chunk);
    ended = true;
    const text = Buffer.concat(chunks).toString("utf8");
    try {
      resolve({ status: res.statusCode, body: text ? JSON.parse(text) : undefined });
    } catch {
      reject(new Error(`${method} ${path.split("?")[0]} did not answer with JSON`));
    }
    return res;
  }) as typeof res.end;
  handler(req, res, ingress).then(
    () => { if (!ended) reject(new Error(`${method} ${path.split("?")[0]} gave no answer`)); },
    reject,
  );
});

const callers = new WeakMap<IncomingMessage, RequestAs>();

/** Keeps who asked before the handler strips any header: the resolver must see
 *  the same request again, forwarding headers included. A process on this
 *  machine is no person, so what it asks is never repeated. */
export function rememberCaller(req: IncomingMessage, ingress: RequestIngress, handler: HttpHandler): void {
  if (ingress.kind === "internal") return;
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !PER_REQUEST.test(name)));
  callers.set(req, requestAs(handler, ingress, headers, req.socket?.remoteAddress));
}

/** More requests as the person who made this one. */
export const requestAsCaller = (req: IncomingMessage): RequestAs | undefined => callers.get(req);

/** Reads for a person, in one Space and with their role there. */
export const readAsPerson = (handler: HttpHandler, person: { userId: string; spaceId: string }): RequestAs =>
  requestAs(handler, { kind: "internal", serviceId: "settings-tree", person }, {});
