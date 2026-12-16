import type { IncomingMessage } from "node:http";
import type { RemoteAccessPolicy, RouteHandler, RouteRequest, SessionEvent } from "@polyth/contracts";
import { REMOTE_CAPABILITY } from "@polyth/contracts";
import { serverServiceKey, type ServerPackage, type ServerPackageHost } from "@polyth/plugins";
import { accountScopedClientOperationId, sessionIdForCreateOperation } from "@polyth/session/create-operation";
import {
  EVENT_PAGE, EVENT_PAGES_MAX, MESSAGES_PER_PAGE, chatRow, fitAnswer, messageOf, openPermission, pendingRequest,
} from "./chat.ts";
import {
  AUDIO_BODY_MAX, AUDIO_RULE_MAX, JSON_BODY_MAX, WATCH_PACKAGE_ID, WATCH_PATH, watchError,
  type WatchMessage,
} from "./model.ts";
import { buildOverview } from "./overview.ts";
import { transcribeWav, type DictationLike } from "./transcribe.ts";

// The watch reaches this server as the person's paired Polyth Link device:
// relayed by that phone, or directly with the companion token the phone got
// for it (an `access-token` principal limited to these routes). Either way
// each route asks for the capability of the core route that does the same.
export const WATCH_REMOTE_ACCESS: RemoteAccessPolicy = {
  routeScopes: [WATCH_PACKAGE_ID],
  http: [
    { methods: ["GET"], path: `${WATCH_PATH}/overview`, capability: REMOTE_CAPABILITY.coreSessionsRead, mutation: false },
    { methods: ["GET"], path: `${WATCH_PATH}/chats/:id`, capability: REMOTE_CAPABILITY.coreSessionsRead, mutation: false },
    { methods: ["POST"], path: `${WATCH_PATH}/chats/:id/messages`, capability: REMOTE_CAPABILITY.coreSessionsMessage, mutation: true, maxBodyBytes: JSON_BODY_MAX },
    { methods: ["POST"], path: `${WATCH_PATH}/chats`, capability: REMOTE_CAPABILITY.coreSessionsCreate, mutation: true, maxBodyBytes: JSON_BODY_MAX },
    { methods: ["POST"], path: `${WATCH_PATH}/chats/:id/request`, capability: REMOTE_CAPABILITY.coreRequestsRespond, mutation: true, maxBodyBytes: JSON_BODY_MAX },
    { methods: ["POST"], path: `${WATCH_PATH}/transcribe`, capability: "dictation.use", mutation: true, maxBodyBytes: AUDIO_RULE_MAX },
  ],
};

const KEY = /^[A-Za-z0-9-]{8,64}$/;
const LANGUAGE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;
const ID = "([A-Za-z0-9._-]{1,128})";
const CHAT = new RegExp(`^${WATCH_PATH}/chats/${ID}$`);
const CHAT_ACTION = new RegExp(`^${WATCH_PATH}/chats/${ID}/(messages|request)$`);
const STATUS: Record<string, number> = {
  invalid: 400, "invalid-input": 400, "audio-invalid": 400, "not-found": 404, forbidden: 404, conflict: 409, unavailable: 503,
};
const BODY: Record<string, string> = {
  "invalid-input": "invalid", forbidden: "not-found", conflict: "conflict", unavailable: "unavailable",
};

const invalid = () => watchError("invalid");
const text = (value: unknown, max: number): string => {
  if (typeof value !== "string") throw invalid();
  const trimmed = value.trim();
  if (!trimmed || Array.from(trimmed).length > max) throw invalid();
  return trimmed;
};
const keyOf = (value: unknown): string => {
  if (typeof value !== "string" || !KEY.test(value)) throw invalid();
  return value;
};

// Serialize creates of one derived id: a repeat that overtakes the original
// waits for it, then finds the chat instead of starting a second one.
const chains = new Map<string, Promise<void>>();
async function once<T>(id: string, run: () => Promise<T>): Promise<T> {
  const previous = chains.get(id) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((done) => { release = done; });
  chains.set(id, current);
  await previous;
  try { return await run(); } finally {
    release();
    if (chains.get(id) === current) chains.delete(id);
  }
}

async function rawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) throw Object.assign(new Error("too large"), { code: "audio-invalid" });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw Object.assign(new Error("too large"), { code: "audio-invalid" });
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const dictationKey = serverServiceKey<DictationLike>("dictation");

  /** The newest events that hold up to `want` messages, ascending, and
   *  whether older events remain unread. Pages backwards from `beforeSeq`. */
  const readTail = async (
    sessions: ReturnType<ServerPackageHost["forSpace"]>["sessions"], id: string, beforeSeq: number | undefined, want: number,
  ) => {
    let events: SessionEvent[] = [];
    let before = beforeSeq;
    let exhausted = false;
    for (let page = 0; page < EVENT_PAGES_MAX; page++) {
      const batch = await sessions.events(id, undefined, { limit: EVENT_PAGE, ...(before ? { beforeSeq: before } : {}) });
      events = [...batch, ...events];
      if (batch.length < EVENT_PAGE) { exhausted = true; break; }
      before = batch[0]!.seq;
      if (events.filter((event) => messageOf(event)).length > want) break;
    }
    return { events, exhausted };
  };

  /** A refused capability is the gateway's 401/403 to give, never ours to map. */
  const refused = new WeakSet<object>();
  const handle = async (rc: RouteRequest): Promise<boolean> => {
    const { path, method, url, space, json } = rc;
    const need = (capability: string) => {
      try { rc.requireCapability(capability); } catch (cause) {
        if (cause && typeof cause === "object") refused.add(cause);
        throw cause;
      }
    };
    if (!path.startsWith(`${WATCH_PATH}/`)) return false;
    const { projects, sessions } = host.forSpace(space);

    if (path === `${WATCH_PATH}/overview` && method === "GET") {
      need(REMOTE_CAPABILITY.coreSessionsRead);
      let list: Awaited<ReturnType<typeof projects.list>> = [];
      try {
        rc.requireCapability(REMOTE_CAPABILITY.coreProjectsRead);
        list = await projects.list();
      } catch { /* a device without project access still sees its chats */ }
      const page = await sessions.summaries?.({ archived: false, limit: 60 });
      const rows = page ? page.sessions : (await sessions.list()).slice(0, 60);
      json(200, buildOverview(rows, list));
      return true;
    }

    const chat = CHAT.exec(path);
    if (chat && method === "GET") {
      need(REMOTE_CAPABILITY.coreSessionsRead);
      const id = chat[1]!;
      const before = url.searchParams.get("before");
      let beforeSeq: number | undefined;
      if (before !== null) {
        beforeSeq = Number(before);
        if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1) throw invalid();
      }
      const session = await sessions.snapshot(id);
      const { events, exhausted } = await readTail(sessions, id, beforeSeq, MESSAGES_PER_PAGE);
      const all = events.flatMap((event) => messageOf(event) ?? []);
      const messages: WatchMessage[] = all.slice(-MESSAGES_PER_PAGE);
      const name = (await projects.get(session.projectId).catch(() => undefined))?.name;
      json(200, fitAnswer({
        chat: chatRow(session, name),
        messages,
        older: all.length > messages.length || !exhausted,
        request: beforeSeq ? null : pendingRequest(events),
      }));
      return true;
    }

    const action = CHAT_ACTION.exec(path);
    if (action && method === "POST") {
      const id = action[1]!;
      const body = await rc.body();
      if (action[2] === "messages") {
        need(REMOTE_CAPABILITY.coreSessionsMessage);
        const message = text(body.text, 4000);
        const key = keyOf(body.key);
        await sessions.snapshot(id);
        await sessions.send(id, {
          text: message,
          delivery: "queue",
          clientOperationId: accountScopedClientOperationId(`watch.${id}.${key}`, space.userId),
        });
        json(200, { ok: true });
        return true;
      }
      need(REMOTE_CAPABILITY.coreRequestsRespond);
      const reply = body.reply;
      if (reply !== "once" && reply !== "reject") throw invalid();
      const requestId = text(body.id, 256);
      await sessions.snapshot(id);
      if (reply === "once") {
        // The watch offers "Allow" only for a request this package called
        // answerable. The route holds itself to that rule, read the same way
        // as the page that showed it: a high-risk, manual or relayed request,
        // or one no longer open, is answered on the phone. Refusing is always safe.
        const { events } = await readTail(sessions, id, undefined, MESSAGES_PER_PAGE);
        if (!openPermission(events, requestId)?.answerable) throw watchError("conflict");
      }
      await sessions.replyPermission(id, requestId, reply);
      json(200, { ok: true });
      return true;
    }

    if (path === `${WATCH_PATH}/chats` && method === "POST") {
      need(REMOTE_CAPABILITY.coreSessionsCreate);
      const body = await rc.body();
      const projectId = text(body.projectId, 256);
      const first = text(body.text, 4000);
      const key = keyOf(body.key);
      if (!(await projects.get(projectId))) throw watchError("not-found");
      if (!sessions.start) throw watchError("unavailable");
      const operation = `watch.${key}`;
      const id = sessionIdForCreateOperation(operation, space);
      const started = await once(id, async () => {
        try {
          const prior = await sessions.snapshot(id);
          if (prior.projectId !== projectId) throw watchError("conflict");
        } catch (cause) {
          if ((cause as { code?: unknown })?.code !== "not-found") throw cause;
        }
        // `start` queues the first turn at most once for this account-scoped key.
        return sessions.start!({
          id, projectId, start: { firstTurn: { text: first, autoTitle: true } },
          clientOperationId: accountScopedClientOperationId(operation, space.userId),
        });
      });
      json(200, { id: started.id });
      return true;
    }

    if (path === `${WATCH_PATH}/transcribe` && method === "POST") {
      need("dictation.use");
      const language = url.searchParams.get("language");
      if (language !== null && !LANGUAGE.test(language)) throw invalid();
      const type = String(rc.req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      if (!["audio/wav", "audio/x-wav", "audio/wave"].includes(type)) throw Object.assign(new Error("type"), { code: "audio-invalid" });
      const audio = await rawBody(rc.req, AUDIO_BODY_MAX);
      json(200, { text: await transcribeWav(host.services.get(dictationKey), audio, language ?? undefined) });
      return true;
    }
    return false;
  };

  const routes: RouteHandler = async (rc) => {
    try {
      return await handle(rc);
    } catch (cause) {
      if (cause && typeof cause === "object" && refused.has(cause)) throw cause;
      const code = String((cause as { code?: unknown } | null)?.code ?? "");
      const status = STATUS[code];
      if (!status) {
        console.error("[polyth] watch route failed", cause);
        rc.json(503, { error: "unavailable" });
        return true;
      }
      const error = code === "unavailable" && (cause as Error).message === "dictation-unavailable"
        ? "dictation-unavailable" : (BODY[code] ?? code);
      rc.json(status, { error });
      return true;
    }
  };

  return { remoteAccess: WATCH_REMOTE_ACCESS, routes };
}
