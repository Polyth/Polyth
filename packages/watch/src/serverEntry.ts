import type { IncomingMessage } from "node:http";
import type { RemoteAccessPolicy, RouteHandler, RouteRequest, SaidMessage, SessionEvent, SessionProjection } from "@polyth/contracts";
import { REMOTE_CAPABILITY } from "@polyth/contracts";
import { SERVER_SESSION_WAITS, SERVER_SETTINGS_TREE, serverServiceKey, type ServerPackage, type ServerPackageHost } from "@polyth/plugins";
import { accountScopedClientOperationId, sessionIdForCreateOperation } from "@polyth/session/create-operation";
import { fitBlocks, parseBlocks } from "./blocks.ts";
import {
  MESSAGE_CHARS, MESSAGES_PER_PAGE, activeAt, activityOf, chatRow, chatState, fitAnswer, liveMessage, repliesOf, shownMessage, watchMessage,
  wholeMessage,
} from "./chat.ts";
import { AGENTS, COACH, type AgentFeedItemLike, type AgentLike, type CoachGlanceLike } from "./companions.ts";
import {
  ANSWER_MAX_BYTES, AUDIO_BODY_MAX, AUDIO_RULE_MAX, JSON_BODY_MAX, WATCH_PACKAGE_ID, WATCH_PATH, clip, watchError,
} from "./model.ts";
import {
  AGENTS_LIMIT, NEEDS_LIMIT, OVERVIEW_LIMIT, agentNeeds, agentRow, buildOverview, cardRequest, coachNeeds, coachRow, listed, tagOf,
  type WatchAbilities, type WatchNeed,
} from "./overview.ts";
import { checkedAnswers, mayAllow, openRequests, questionItems, type OpenRequest } from "./requests.ts";
import { transcribeWav, type DictationLike } from "./transcribe.ts";
import { holdUntilChanged, waitOf } from "./wait.ts";

const C = REMOTE_CAPABILITY;

type Name =
  | "overview" | "chat" | "message" | "send" | "create" | "request" | "question" | "stop" | "continue" | "read" | "archive"
  | "agent" | "report" | "agentSay" | "agentStop" | "agentEnabled" | "agentSettle" | "agentSeen"
  | "coach" | "coachSay" | "coachAct" | "coachMark" | "transcribe";

interface Route { method: "GET" | "POST"; path: string; capability: string; maxBodyBytes?: number }
const get = (path: string, capability: string): Route => ({ method: "GET", path: `${WATCH_PATH}/${path}`, capability });
const post = (path: string, capability: string, maxBodyBytes = JSON_BODY_MAX): Route =>
  ({ method: "POST", path: `${WATCH_PATH}/${path}`, capability, maxBodyBytes });

/** Every route once: the gateway's rules and the handlers read the same list.
 *  Each asks for the capability of the core route that does the same. */
const ROUTES: Record<Name, Route> = {
  overview: get("overview", C.coreSessionsRead),
  chat: get("chats/:id", C.coreSessionsRead),
  message: get("chats/:id/messages/:item", C.coreSessionsRead),
  send: post("chats/:id/messages", C.coreSessionsMessage),
  create: post("chats", C.coreSessionsCreate),
  request: post("chats/:id/request", C.coreRequestsRespond),
  question: post("chats/:id/question", C.coreRequestsRespond),
  stop: post("chats/:id/stop", C.coreSessionsControl),
  continue: post("chats/:id/continue", C.coreSessionsControl),
  read: post("chats/:id/read", C.coreSessionsRead),
  archive: post("chats/:id/archive", C.coreSessionsControl),
  agent: get("agents/:id", C.watchAgents),
  report: get("agents/:id/reports/:item", C.watchAgents),
  agentSay: post("agents/:id/say", C.watchAgents),
  agentStop: post("agents/:id/stop", C.watchAgents),
  agentEnabled: post("agents/:id/enabled", C.watchAgents),
  agentSettle: post("agents/:id/settle", C.watchAgents),
  agentSeen: post("agents/:id/seen", C.watchAgents),
  coach: get("coach", C.watchCoach),
  coachSay: post("coach/say", C.watchCoach),
  coachAct: post("coach/act", C.watchCoach),
  coachMark: post("coach/mark", C.watchCoach),
  transcribe: post("transcribe", C.dictationUse, AUDIO_RULE_MAX),
};

// The watch reaches this server with a token of its own (an `access-token`
// principal limited to these routes), or relayed by the person's paired
// Polyth Link phone as that device.
export const WATCH_REMOTE_ACCESS: RemoteAccessPolicy = {
  routeScopes: [WATCH_PACKAGE_ID],
  http: Object.values(ROUTES).map(({ method, path, capability, maxBodyBytes }) => ({
    methods: [method], path, capability, mutation: method === "POST", ...(maxBodyBytes ? { maxBodyBytes } : {}),
  })),
};

const MATCHERS = (Object.entries(ROUTES) as Array<[Name, Route]>).map(([name, { method, path }]) => ({
  name, method, pattern: new RegExp(`^${path.replace(/:[a-z]+/g, "([A-Za-z0-9._-]{1,128})")}$`),
}));

const KEY = /^[A-Za-z0-9-]{8,64}$/;
const LANGUAGE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;
const TEXT_MAX = 4000;
/** Events read per page of a chat's newest history, and pages at most. */
const EVENT_PAGE = 200;
const EVENT_PAGES_MAX = 5;
/** How many list rows carry the last words said, and chats read for requests. */
const PREVIEWS = 14;
const WAITING_CHATS = 6;
const REPORT_CHARS = 1500;
const REPORTS_PER_PAGE = 8;

const STATUS: Record<string, number> = {
  invalid: 400, "invalid-input": 400, "audio-invalid": 400, "not-found": 404, forbidden: 403, conflict: 409, "not-paused": 409,
  "not-running": 409, unavailable: 503, unsupported: 503,
};
const BODY: Record<string, string> = {
  "invalid-input": "invalid", "not-paused": "conflict", "not-running": "conflict", unsupported: "unavailable",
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
const whole = (value: unknown, least = 0): number => {
  const number = typeof value === "string" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < least) throw invalid();
  return number;
};
const flag = (value: unknown): boolean => {
  if (typeof value !== "boolean") throw invalid();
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

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const dictationKey = serverServiceKey<DictationLike>("dictation");
  type Sessions = ReturnType<ServerPackageHost["forSpace"]>["sessions"];
  const waits = () => host.services.get(SERVER_SESSION_WAITS);

  /** The newest events of a chat: enough to find `open` requests, and at
   *  least one page for what its agent does now. */
  const newest = async (sessions: Sessions, id: string, open: number): Promise<{ events: SessionEvent[]; requests: Map<string, OpenRequest> }> => {
    let events: SessionEvent[] = [];
    let requests = new Map<string, OpenRequest>();
    for (let page = 0; page < EVENT_PAGES_MAX; page++) {
      const batch = await sessions.events(id, undefined, { limit: EVENT_PAGE, ...(events.length ? { beforeSeq: events[0]!.seq } : {}) });
      events = [...batch, ...events];
      requests = openRequests(id, events);
      if (batch.length < EVENT_PAGE || requests.size >= open) break;
    }
    return { events, requests };
  };
  const asked = (session: Pick<SessionProjection, "attention" | "status">): number =>
    Math.max((session.attention?.permissions ?? 0) + (session.attention?.questions ?? 0), session.status === "waiting" ? 1 : 0);
  /** One open request of a chat, or undefined: answered, expired or unknown. */
  const requestOf = async (sessions: Sessions, id: string, kind: OpenRequest["request"]["kind"], requestId: string): Promise<OpenRequest | undefined> => {
    const session = await sessions.snapshot(id);
    return (await newest(sessions, id, Math.max(1, asked(session)))).requests.get(`${kind}:${requestId}`);
  };

  // The last words of a chat change only when the chat does.
  const lastWords = new Map<string, SaidMessage | undefined>();
  const lastSaid = async (sessions: Sessions, session: SessionProjection): Promise<SaidMessage | undefined> => {
    const key = `${session.spaceId ?? ""}/${session.id}/${session.updatedAt}/${session.lastTurnAt ?? 0}`;
    if (!lastWords.has(key)) {
      const page = await sessions.said?.({ sessionIds: [session.id], limit: 1 }).catch(() => undefined);
      if (lastWords.size > 400) lastWords.clear();
      lastWords.set(key, page?.messages.at(-1));
    }
    return lastWords.get(key);
  };

  interface Call {
    rc: RouteRequest;
    sessions: Sessions;
    projects: ReturnType<ServerPackageHost["forSpace"]>["projects"];
    id: string;
    item: string;
    /** The second watch app and later. */
    rich: boolean;
    /** The app's own language, when it said. */
    language?: string;
    may(capability: string): boolean;
  }

  const overview = async ({ rc, sessions, projects, rich, language, may }: Call) => {
    const { space } = rc;
    const listProjects = async () => may(C.coreProjectsRead) ? projects.list() : [];
    const rows = async (query: { limit: number; attentionOnly?: true; pinned?: true }): Promise<SessionProjection[]> =>
      (await sessions.summaries?.({ archived: false, ...query }))?.sessions ?? [];
    const recent = async () => sessions.summaries ? rows({ limit: 60 }) : (await sessions.list()).slice(0, 60);
    if (!rich) return buildOverview(await recent(), await listProjects());

    const can: WatchAbilities = {
      message: may(C.coreSessionsMessage), create: may(C.coreSessionsCreate), respond: may(C.coreRequestsRespond),
      control: may(C.coreSessionsControl), dictate: may(C.dictationUse),
    };
    const agentsService = may(C.watchAgents) ? host.services.get(AGENTS) : undefined;
    const coachService = may(C.watchCoach) ? host.services.get(COACH) : undefined;
    // A failing extra never costs the person their chats.
    const extra = async <T,>(what: string, read: Promise<T> | undefined): Promise<T | undefined> => {
      try { return await read; } catch (cause) { console.error(`[polyth] watch ${what} failed`, cause); return undefined; }
    };
    const build = async () => {
      const [list, ...pages] = await Promise.all([
        listProjects(), recent(), rows({ limit: 20, attentionOnly: true }), rows({ limit: 12, pinned: true }),
      ]);
      const [agents, day] = await Promise.all([
        extra<AgentLike[]>("agents", agentsService?.list(space, { ...(language ? { language } : {}) })), extra<CoachGlanceLike | undefined>("coach", coachService?.glance(space)),
      ]);
      const chats = [...new Map(pages.flat().map((session) => [session.id, session])).values()]
        .filter((session) => listed(session, agents !== undefined))
        .sort((a, b) => activeAt(b) - activeAt(a));
      const waiting = chats.filter((session) => chatState(session) === "attention").slice(0, WAITING_CHATS);
      const seats = [
        ...waiting.map((session) => ({ id: session.id, name: session.title || "Chat", open: asked(session), only: undefined as Set<string> | undefined, agentId: undefined as string | undefined })),
        ...(agents ?? []).filter((agent) => agent.waiting.length).slice(0, WAITING_CHATS).map((agent) => ({
          id: agent.waiting[0]!.sessionId, name: agent.name, open: agent.waiting.length,
          only: new Set(agent.waiting.map((wait) => `${wait.kind}:${wait.requestId}`)), agentId: agent.id,
        })),
      ];
      const [asks, last] = await Promise.all([
        Promise.all(seats.map(async (seat): Promise<WatchNeed[]> => {
          const found = await newest(sessions, seat.id, seat.open).catch(() => undefined);
          return [...found?.requests ?? []].filter(([key]) => !seat.only || seat.only.has(key)).slice(0, 2).map(([key, { request }]) => ({
            key, from: seat.agentId ? "agent" : "chat", name: clip(seat.name, 80), at: request.at, chatId: seat.id,
            ...(seat.agentId ? { agentId: seat.agentId } : {}), request: cardRequest(request),
          }));
        })),
        Promise.all(chats.slice(0, PREVIEWS).map(async (session) => [session.id, await lastSaid(sessions, session)] as const)),
      ]);
      const needs = [...asks.flat(), ...(agents ?? []).flatMap(agentNeeds), ...(day ? coachNeeds(day) : [])]
        .sort((a, b) => b.at - a.at).slice(0, NEEDS_LIMIT);
      // An old chat that waits or is pinned is never pushed out by newer ones.
      const kept = (session: SessionProjection) => session.pinned !== undefined || chatState(session) === "attention";
      const answer = buildOverview([...chats.filter(kept), ...chats.filter((session) => !kept(session))].slice(0, OVERVIEW_LIMIT), list, {
        can, needs,
        ...(agents ? { agents: agents.slice(0, AGENTS_LIMIT).map(agentRow) } : {}),
        ...(day ? { coach: coachRow(day) } : {}),
        last: new Map(last.flatMap(([id, message]) => message ? [[id, message] as const] : [])),
      });
      return { ...answer, now: Date.now(), tag: tagOf(answer) };
    };
    return holdUntilChanged(rc, build, (ms, signal) => waits()?.projection(ms, signal), 1500);
  };

  const chat = async ({ rc, sessions, projects, id, rich }: Call) => {
    const { url } = rc;
    const before = url.searchParams.get("before");
    const beforeSeq = before === null ? undefined : whole(before, 1);
    const since = whole(url.searchParams.get("since") ?? 0);
    const said = sessions.said;
    if (!said) throw watchError("unavailable");
    const build = async () => {
      const session = await sessions.snapshot(id);
      let cursor: { time: number; sessionId: string; seq: number } | undefined;
      if (beforeSeq) {
        const [event] = await sessions.events(id, beforeSeq - 1, { beforeSeq: beforeSeq + 1, limit: 1 });
        if (!event) throw invalid();
        cursor = { time: event.time, sessionId: id, seq: beforeSeq };
      }
      const page = await said({ sessionIds: [id], limit: MESSAGES_PER_PAGE, ...(cursor ? { before: cursor } : {}) });
      const [name, tail] = await Promise.all([
        projects.get(session.projectId).then((project) => project?.name).catch(() => undefined),
        cursor ? undefined : newest(sessions, id, asked(session)),
      ]);
      const working = chatState(session) !== "idle" && chatState(session) !== "error";
      const requests = [...tail?.requests.values() ?? []].map((open) => open.request);
      const older = page.before !== null;
      if (!rich) {
        return fitAnswer({
          chat: chatRow(session, name), messages: page.messages.map((message) => watchMessage(message, false)), older,
          request: requests[0] ?? null,
        });
      }
      const live = tail && working ? liveMessage(sinceTurn(tail.events)) : undefined;
      const shown = live && !page.messages.some((message) => message.id === live.id) ? [...page.messages, live] : page.messages;
      const last = page.messages.at(-1);
      const queued = tail ? await sessions.queueList?.(id).catch(() => []) ?? [] : [];
      const replies = working ? undefined : repliesOf(last);
      const suggestion = working || !tail ? undefined
        : session.promptSuggestion ?? (session.assist && session.assist.atSeq >= (last?.seq ?? 0) ? session.assist.suggestion : undefined);
      const answer = fitAnswer({
        chat: chatRow(session, name), messages: shown.map((message) => watchMessage(message, true)), older,
        requests: requests.slice(0, 4),
        ...(tail && working && !requests.length ? { activity: activityOf(tail.events, session.lastTurnAt) } : {}),
        ...(replies ? { replies } : {}),
        ...(suggestion ? { suggestion: clip(suggestion, 300) } : {}),
        ...(queued.length ? { queued: queued.filter((entry) => !entry.hiddenUserMessage && entry.displayText !== "")
          .slice(0, 5).map((entry) => ({ id: entry.id, text: clip(entry.displayText ?? entry.text, 300) })) } : {}),
      });
      // The whole page decides the tag and the order; a message the watch has
      // already (`since`) is named, not sent again.
      return {
        ...answer, tag: tagOf(answer), order: answer.messages.map((message) => message.id!),
        messages: answer.messages.filter((message) => message.live || message.seq > since),
      };
    };
    return rich && !beforeSeq
      ? holdUntilChanged(rc, build as () => Promise<{ tag: string }>, (ms, signal) => waits()?.event(id, ms, signal), 700)
      : build();
  };

  /** One stored message by its place in the chat. */
  const message = async ({ rc, sessions, id, item }: Call) => {
    const seq = whole(item, 1);
    await sessions.snapshot(id);
    const [event] = await sessions.events(id, seq - 1, { beforeSeq: seq + 1, limit: 1 });
    const found = event && shownMessage(event);
    if (!found) throw watchError("not-found");
    return { role: found.role, ...wholeMessage(found.text, whole(rc.url.searchParams.get("from") ?? 0)) };
  };

  const agents = () => {
    const service = host.services.get(AGENTS);
    if (!service) throw watchError("not-found");
    return service;
  };
  const coach = () => {
    const service = host.services.get(COACH);
    if (!service) throw watchError("not-found");
    return service;
  };

  const feedItem = ({ text: report, cut: short, ...item }: AgentFeedItemLike) => {
    const all = parseBlocks(report ?? "").blocks;
    const { blocks, used } = fitBlocks(all, REPORT_CHARS);
    return {
      ...item, said: item.said.slice(-4).map((words) => clip(words, MESSAGE_CHARS)),
      ...(blocks.length ? { blocks } : {}),
      ...(short || used < all.length || blocks.some((block, at) => block !== all[at]) ? { cut: true as const } : {}),
    };
  };

  const agent = async ({ rc, sessions, id, language }: Call) => {
    const before = rc.url.searchParams.get("before") ?? undefined;
    const build = async () => {
      const page = await agents().page(rc.space, id, { limit: REPORTS_PER_PAGE, ...(before ? { before } : {}), ...(language ? { language } : {}) });
      if (!page) throw watchError("not-found");
      const { waiting, needs, ...row } = page.agent;
      const requests = before ? [] : (await Promise.all([...new Set(waiting.map((wait) => wait.sessionId))].slice(0, 3).map(async (chatId) =>
        [...(await newest(sessions, chatId, waiting.length).catch(() => undefined))?.requests ?? []]
          .filter(([key]) => waiting.some((wait) => key === `${wait.kind}:${wait.requestId}`)).map(([, open]) => open.request)))).flat();
      const answer = {
        agent: { ...agentRow(page.agent), ...(row.description ? { description: row.description } : {}) },
        requests: requests.slice(0, 4), needs, feed: page.feed.map(feedItem), older: page.older,
        ...(page.queued.length ? { queued: page.queued.slice(0, 5).map((entry) => ({ id: entry.id, text: clip(entry.text, 300) })) } : {}),
      };
      while (answer.feed.length > 1 && jsonBytes(answer) > ANSWER_MAX_BYTES) { answer.feed.pop(); answer.older = true; }
      return { ...answer, tag: tagOf(answer) };
    };
    return holdUntilChanged(rc, build, (ms, signal) => waits()?.projection(ms, signal), 1000);
  };

  const report = async ({ rc, id, item }: Call) => {
    let before: string | undefined;
    for (let round = 0; round < 5; round++) {
      const page = await agents().page(rc.space, id, { limit: 30, ...(before ? { before } : {}) });
      const found = page?.feed.find((entry) => entry.runId === item);
      if (found?.text) {
        return { role: "assistant", ...wholeMessage(found.text, whole(rc.url.searchParams.get("from") ?? 0)), ...(found.cut ? { cut: true } : {}) };
      }
      if (found || !page?.older || !page.feed.length) break;
      before = page.feed.at(-1)!.runId;
    }
    throw watchError("not-found");
  };

  const settle = async ({ rc, id, language }: Call) => {
    const body = await rc.body();
    const { answer, options } = body;
    if (answer !== undefined && answer !== "yes" && answer !== "no") throw invalid();
    if (options !== undefined && (!Array.isArray(options) || options.some((option) => typeof option !== "string"))) throw invalid();
    await agents().settle(rc.space, id, {
      runId: text(body.runId, 200), index: whole(body.index), clientId: keyOf(body.key),
      ...(answer ? { answer } : {}), ...(options?.length ? { options: options as string[] } : {}),
      ...(body.text !== undefined ? { text: text(body.text, TEXT_MAX) } : {}), ...(language ? { language } : {}),
    }, async (change) => host.services.get(SERVER_SETTINGS_TREE)!.allow(rc, change));
    return { ok: true };
  };

  const create = async ({ rc, sessions, projects }: Call) => {
    const { space } = rc;
    const body = await rc.body();
    const projectId = text(body.projectId, 256);
    const first = text(body.text, TEXT_MAX);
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
    return { id: started.id };
  };

  const ok = { ok: true };
  const handlers: Record<Name, (call: Call) => Promise<unknown>> = {
    overview, chat, message, create, agent, report, agentSettle: settle,

    async send({ rc, sessions, id }) {
      const body = await rc.body();
      const said = text(body.text, TEXT_MAX);
      const key = keyOf(body.key);
      await sessions.snapshot(id);
      await sessions.send(id, {
        text: said, delivery: "queue", clientOperationId: accountScopedClientOperationId(`watch.${id}.${key}`, rc.space.userId),
      });
      return ok;
    },

    async request({ rc, sessions, id }) {
      const body = await rc.body();
      const { reply } = body;
      if (reply !== "once" && reply !== "reject") throw invalid();
      const requestId = text(body.id, 256);
      const open = await requestOf(sessions, id, "permission", requestId);
      // The watch offers Allow only as this package said it may, and the route
      // holds itself to that rule: what reaches outside, is too long for the
      // wrist or is no longer open is not allowed here, and a risky request
      // only with the proof of what was on the screen. Refusing is always safe.
      if (reply === "once" && !mayAllow(open?.request, body.seen)) throw watchError("conflict");
      await sessions.replyPermission(open?.request.chatId ?? id, requestId, reply);
      return ok;
    },

    async question({ rc, sessions, id }) {
      const body = await rc.body();
      const requestId = text(body.id, 256);
      const open = await requestOf(sessions, id, "question", requestId);
      const chatId = open?.request.chatId ?? id;
      if (body.dismiss === true) {
        await sessions.replyQuestion(chatId, requestId, { __reject: true });
        return ok;
      }
      if (!open) throw watchError("conflict");
      await sessions.replyQuestion(chatId, requestId, checkedAnswers(questionItems(open.data), body.answers));
      return ok;
    },

    async stop({ sessions, id }) {
      await sessions.abort(id, { source: "watch" });
      return ok;
    },
    async continue({ sessions, id }) {
      if (!sessions.continuePaused) throw watchError("unavailable");
      await sessions.continuePaused(id, { source: "watch" });
      return ok;
    },
    async read({ rc, sessions, id }) {
      await sessions.markRead?.(id, whole((await rc.body()).seq, 1));
      return ok;
    },
    async archive({ sessions, id }) {
      await sessions.archive(id);
      return ok;
    },

    async agentSay({ rc, id }) {
      const body = await rc.body();
      // No words: just wake it now.
      const said = body.text === undefined || body.text === "" ? undefined : text(body.text, TEXT_MAX);
      await agents().say(rc.space, id, { clientId: keyOf(body.key), ...(said ? { text: said } : {}) });
      return ok;
    },
    async agentStop({ rc, id }) {
      return { ok: true, stopped: await agents().stop(rc.space, id) };
    },
    async agentEnabled({ rc, id }) {
      await agents().setEnabled(rc.space, id, flag((await rc.body()).on));
      return ok;
    },
    async agentSeen({ rc, id }) {
      await agents().seen(rc.space, id);
      return ok;
    },

    async coach({ rc }) {
      const build = async () => {
        const day = await coach().glance(rc.space);
        if (!day) throw watchError("not-found");
        return { day, tag: tagOf(day) };
      };
      return holdUntilChanged(rc, build, (ms, signal) => waits()?.projection(ms, signal), 1000);
    },
    async coachSay({ rc }) {
      const body = await rc.body();
      const zone = body.timeZone;
      const { sessionId, startError } = await coach().say(rc.space, {
        text: text(body.text, TEXT_MAX), clientId: keyOf(body.key),
        ...(typeof zone === "string" && zone.length <= 64 ? { timeZone: zone } : {}),
      });
      return { id: sessionId, ...(startError ? { failed: true } : {}) };
    },
    async coachAct({ rc }) {
      const body = await rc.body();
      const { status, message: words } = await coach().act(rc.space, { cardId: text(body.card, 200), actionId: text(body.action, 200) });
      return { status, ...(words ? { message: clip(words, 400) } : {}) };
    },
    async coachMark({ rc }) {
      const { kind, id, done } = await rc.body();
      if (kind !== "task" && kind !== "practice") throw invalid();
      await coach().mark(rc.space, { kind, id: text(id, 200), done: flag(done) });
      return ok;
    },

    async transcribe({ rc }) {
      const language = rc.url.searchParams.get("language");
      if (language !== null && !LANGUAGE.test(language)) throw invalid();
      const type = String(rc.req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      if (!["audio/wav", "audio/x-wav", "audio/wave"].includes(type)) throw Object.assign(new Error("type"), { code: "audio-invalid" });
      const audio = await rawBody(rc.req, AUDIO_BODY_MAX);
      return { text: await transcribeWav(host.services.get(dictationKey), audio, language ?? undefined) };
    },
  };

  const routes: RouteHandler = async (rc) => {
    if (!rc.path.startsWith(`${WATCH_PATH}/`)) return false;
    const found = MATCHERS.flatMap(({ name, method, pattern }) => {
      const match = method === rc.method ? pattern.exec(rc.path) : null;
      return match ? [{ name, id: match[1] ?? "", item: match[2] ?? "" }] : [];
    })[0];
    if (!found) return false;
    // A refused capability is the gateway's 401/403 to give, never ours to map.
    rc.requireCapability(ROUTES[found.name].capability);
    try {
      waitOf(rc);
      const language = rc.url.searchParams.get("lang");
      if (language !== null && !LANGUAGE.test(language)) throw invalid();
      rc.json(200, await handlers[found.name]({
        rc, ...host.forSpace(rc.space), id: found.id, item: found.item, rich: rc.url.searchParams.get("v") === "2", ...(language ? { language } : {}),
        may: (capability) => { try { rc.requireCapability(capability); return true; } catch { return false; } },
      }));
    } catch (cause) {
      const code = String((cause as { code?: unknown } | null)?.code ?? "");
      // Reading what is not the person's own says no more than a missing chat.
      const status = code === "forbidden" && rc.method === "GET" ? 404 : STATUS[code];
      if (!status) {
        console.error("[polyth] watch route failed", cause);
        rc.json(503, { error: "unavailable" });
        return true;
      }
      rc.json(status, {
        error: status === 404 ? "not-found"
          : code === "unavailable" && (cause as Error).message === "dictation-unavailable" ? "dictation-unavailable" : (BODY[code] ?? code),
      });
    }
    return true;
  };

  return { remoteAccess: WATCH_REMOTE_ACCESS, routes };
}

/** The events of the running turn: words of an interrupted one are not live. */
function sinceTurn(events: readonly SessionEvent[]): readonly SessionEvent[] {
  const from = events.findLastIndex((event) => event.type === "turn/started" || event.type === "turn/stopped");
  return from < 0 ? events : events[from]!.type === "turn/stopped" ? [] : events.slice(from);
}
