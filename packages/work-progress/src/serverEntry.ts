import { randomUUID } from "node:crypto";
import { sessionAccessAtLeast, type JsonObject, type RouteHandler, type SessionProjection, type SessionService } from "@polyth/contracts";
import {
  localOnlyRemoteAccess, SERVER_DELEGATION_GATE, SERVER_TURN_STARTED_BUS, SERVER_TURN_STOPPED_BUS, SESSION_ATTENTION_SERVICE,
  systemAppendSessionEvent, systemSessionsForSession, type ServerPackage, type ServerPackageHost,
} from "@polyth/plugins";
import { effectiveHistory } from "@polyth/session";
import { lastEvents } from "@polyth/standing-chat/server";
import {
  ASK_CLOSED, ASK_OPENED, askText, LIMIT_EVENTS, LIMIT_HELD, LIMIT_SET, limitCost, limitState, refusal, roomFor,
  type LimitAnswer, type LimitState,
} from "./limit.ts";
import { helpersOf, mainChat, typedEvents, wayUp } from "./tree.ts";
import {
  AT_WORK, buildWork, HELPER_EVENTS, helperState, helperTail, inTurn, isHelper, MAIN_EVENTS, neverStarted, readMain, spentCost, tailKnown,
  WORK_PACKAGE_ID, type HelperTail, type WorkBrief, type WorkDto, type WorkLimit,
} from "./work.ts";

const ROUTE = /^\/api\/sessions\/([^/]+)\/work(?:\/(limit|finish))?$/;
const ENTRIES = 60;
const ENTRIES_MAX = 2_000;
const TAILS_MAX = 2_000;
const SAY_MAX = 600;
/** A chat is woken by the end of its helpers a moment after they end. */
const SETTLE_MS = 4_000;
/** What holds a question back can go without a turn to tell of it: a pause
 *  ends, a helper is put away. */
const AGAIN_MS = 60_000;

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

interface Work {
  main: SessionProjection;
  /** Nobody is above it, seen by the reader or not: the work's limit is its own. */
  top: boolean;
  helpers: SessionProjection[];
  spent: number;
}

export function createWorkProgress(host: ServerPackageHost, { settleMs = SETTLE_MS, againMs = AGAIN_MS } = {}): ServerPackage {
  // Only a local server may look after a chat while nobody is asking.
  const limits = host.deployment === "local-trusted";
  let active = false;
  let stopping = false;

  // The way up as the store has it, for the server's own eyes only.
  const stored = {
    async snapshot(id: string) {
      const chat = await host.store.projection(id);
      if (!chat) throw fail("not-found", "session not found");
      return chat;
    },
  };

  // ---- what the chats say ----

  async function readWork(sessions: SessionService, sessionId: string): Promise<Work> {
    const main = await mainChat(sessions, sessionId);
    const top = !isHelper(main) || (await mainChat(stored, main.id)).id === main.id;
    const helpers = (await helpersOf(sessions, host.store, main.id)).filter((chat) => !neverStarted(chat));
    return { main, top, helpers, spent: spentCost([main, ...helpers]) };
  }

  const tails = new Map<string, { seq: number; tail: HelperTail }>();
  async function tailOf({ id }: SessionProjection): Promise<HelperTail> {
    const seq = await host.store.latestSeq(id);
    const known = tails.get(id);
    const tail = known?.seq === seq ? known.tail : helperTail((await lastEvents(host.store, id, HELPER_EVENTS, tailKnown)).events);
    tails.delete(id);
    tails.set(id, { seq, tail });
    if (tails.size > TAILS_MAX) tails.delete(tails.keys().next().value!);
    return tail;
  }

  const readLimit = async (mainId: string): Promise<LimitState> =>
    await host.store.hasEventOfType?.(mainId, LIMIT_SET) === false
      ? limitState([]) : limitState(await typedEvents(host.store, mainId, LIMIT_EVENTS));

  const shownLimit = ({ cost, ask }: LimitState): WorkLimit | undefined =>
    cost === undefined ? undefined : { cost, ...(ask && !ask.said ? { ask: { spent: ask.spent, at: ask.at } } : {}) };

  const mayChange = ({ top, main: { sharing, status } }: Work): boolean =>
    limits && top && status !== "archived" && (!sharing || sessionAccessAtLeast(sharing.access, "collaborate"));

  function brief(work: Work, limit: WorkLimit | undefined): WorkBrief {
    const { main, helpers, spent } = work;
    return {
      sessionId: main.id,
      title: main.title,
      total: helpers.length,
      working: helpers.filter((chat) => AT_WORK.has(helperState(chat))).length,
      waits: (main.attention?.questions ?? 0) + (main.attention?.permissions ?? 0) > 0,
      cost: spent,
      ...(limit ? { limit } : {}),
      editable: mayChange(work),
    };
  }

  async function whole(work: Work, limit: WorkLimit | undefined, entries: number): Promise<WorkDto> {
    const { main } = work;
    const helpers = [];
    for (const chat of work.helpers) helpers.push({ chat, tail: await tailOf(chat) });
    const log = await typedEvents(host.store, main.id, [...MAIN_EVENTS, "session/rewound", "session/rewind-cleared"]);
    return { ...brief(work, limit), ...buildWork({ main, helpers, ...readMain(main.id, effectiveHistory(log).events), limit: entries }) };
  }

  // ---- the limit ----

  const append = (sessionId: string, type: string, data: JsonObject) =>
    systemAppendSessionEvent(host, sessionId, type, data, { ignorable: true, producerPlugin: WORK_PACKAGE_ID });
  const closeAsk = (mainId: string, requestId: string, answer: LimitAnswer, more: JsonObject = {}) =>
    append(mainId, ASK_CLOSED, { requestId, source: WORK_PACKAGE_ID, answer, ...more });

  // One decision at a time for each work.
  const turns = new Map<string, Promise<unknown>>();
  function serial<T>(mainId: string, run: () => Promise<T>): Promise<T> {
    const next = (turns.get(mainId) ?? Promise.resolve()).then(run, run);
    const done = next.catch(() => undefined).then(() => { if (turns.get(mainId) === done) turns.delete(mainId); });
    turns.set(mainId, done);
    return next;
  }

  /** Why nobody may start in this work now. */
  const spentOut = (mainId: string) => serial(mainId, async () => {
    const { cost, held, finishing } = await readLimit(mainId);
    if (cost === undefined) return undefined;
    const { spent } = await readWork(await systemSessionsForSession(host, mainId), mainId);
    if (roomFor(cost, spent)) return undefined;
    if (!held && !finishing) await append(mainId, LIMIT_HELD, { spent }).catch(() => undefined);
    // A workflow is refused between turns: no end of one would come after.
    settled({ sessionId: mainId });
    return refusal(cost, spent, finishing);
  });

  host.services.provide(SERVER_DELEGATION_GATE, {
    async refusal(sessionId, to) {
      if (!active || !limits) return undefined;
      const up = await wayUp(stored, sessionId);
      const own = up.at(-1)!.id;
      if (to === undefined) return spentOut(own);
      // Words to a chat it works for are a report; one at work only hears more.
      if (up.some(({ id }) => id === to) || AT_WORK.has(helperState(await stored.snapshot(to)))) return undefined;
      const theirs = (await mainChat(stored, to)).id;
      return await spentOut(own) ?? (theirs === own || theirs === to ? undefined : spentOut(theirs));
    },
  });

  /** A turn began or ended in this work: its limit may have something to ask,
   *  or have been answered by what the person wrote. */
  async function review(sessionId: string): Promise<void> {
    if (!active) return;
    const { id } = await mainChat(stored, sessionId);
    if (await host.store.hasEventOfType?.(id, LIMIT_HELD) === false) return;
    await serial(id, async () => {
      // Switched off meanwhile: its questions were just taken back.
      if (!active) return;
      const { cost, held, ask } = await readLimit(id);
      // Written past, or raised by a server that stopped before it closed this.
      if (ask && (ask.said || !held)) await closeAsk(id, ask.id, ask.said ? "said" : "raise");
      else if (ask) return;
      if (!held || cost === undefined) return;
      const work = await readWork(await systemSessionsForSession(host, id), id);
      const { main } = work;
      if (main.status === "archived" || roomFor(cost, work.spent)) return;
      const resting = !inTurn(main) && !main.paused && !main.resume && !main.waits?.length;
      if (!resting || work.helpers.some((chat) => AT_WORK.has(helperState(chat)))) {
        if (!timers.has(id)) look(id, againMs);
        return;
      }
      await append(id, ASK_OPENED, { requestId: `work-limit:${randomUUID()}`, source: WORK_PACKAGE_ID, text: askText(cost, work.spent), cost, spent: work.spent });
      host.services.get(SESSION_ATTENTION_SERVICE)?.waitingForPerson(id);
    });
  }

  const reviewed = (sessionId: string): void => {
    void review(sessionId).catch((error) => { if (active) console.warn("[polyth] work-progress: limit check failed", error); });
  };
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const look = (sessionId: string, after: number): void => {
    if (!active) return;
    clearTimeout(timers.get(sessionId));
    const timer = setTimeout(() => { timers.delete(sessionId); reviewed(sessionId); }, after);
    timer.unref?.();
    timers.set(sessionId, timer);
  };
  const settled = ({ sessionId }: { sessionId: string }): void => look(sessionId, settleMs);

  /** The works, of every Space, where a start was ever refused. */
  async function heldWorks(): Promise<string[]> {
    const spaces = new Set((await host.projects.list()).flatMap(({ spaceId }) => spaceId ? [spaceId] : []));
    const found: string[] = [];
    for (const spaceId of spaces) found.push(...await host.store.sessionsWithEventOfType?.(LIMIT_HELD, { spaceId }) ?? []);
    return found;
  }

  const takeBack = (mainId: string) => serial(mainId, async () => {
    const { ask } = await readLimit(mainId);
    if (ask) await closeAsk(mainId, ask.id, ask.said ? "said" : "off");
  });

  // ---- what the person asks for ----

  const said = (value: unknown): string => {
    const words = typeof value === "string" ? value.trim() : "";
    if (words.length > SAY_MAX) throw fail("invalid-input", "say is too long");
    return words;
  };

  async function setLimit(sessions: SessionService, { main, spent }: Work, input: Record<string, unknown>): Promise<void> {
    const cost = limitCost(input.cost);
    if (cost === undefined) throw fail("invalid-input", "cost must be whole dollars, or null for no limit");
    const words = said(input.say);
    const set = (value: number | undefined) => append(main.id, LIMIT_SET, { ...(value === undefined ? {} : { cost: value }), spent });
    const before = await serial(main.id, async () => {
      const now = await readLimit(main.id);
      if (now.cost !== (cost ?? undefined) || now.held) await set(cost ?? undefined);
      return now;
    });
    const { held, ask } = before;
    if (!roomFor(cost ?? undefined, spent) || !(held || (ask && !ask.said))) return;
    // The agent was told to stop for the limit, so it is told to go on. The
    // money is there first: it may hand work out at once.
    if (words) try {
      await sessions.send(main.id, { text: words, delivery: "queue" });
    } catch (error) {
      // It could not be told: everything stays as it was.
      await serial(main.id, async () => {
        await set(before.cost);
        await append(main.id, LIMIT_HELD, { spent });
      });
      settled({ sessionId: main.id });
      throw error;
    }
    if (ask) await serial(main.id, async () => {
      if ((await readLimit(main.id)).ask?.id === ask.id) await closeAsk(main.id, ask.id, "raise");
    });
  }

  async function finish(sessions: SessionService, { main }: Work, input: Record<string, unknown>): Promise<void> {
    const words = said(input.say);
    const { ask } = await readLimit(main.id);
    if (!ask || ask.said) throw fail("conflict", "The limit no longer asks");
    // The question stays while the chat could not be told.
    if (words) await sessions.send(main.id, { text: words, delivery: "queue" });
    await serial(main.id, () => closeAsk(main.id, ask.id, "finish", { say: words }));
  }

  const routes: RouteHandler = async (rc) => {
    const match = ROUTE.exec(rc.path);
    if (!match) return false;
    const action = match[2];
    if (rc.method !== (action === "limit" ? "PUT" : action ? "POST" : "GET")) return false;
    const sessions = host.forSpace(rc.space).sessions;
    let work = await readWork(sessions, match[1]!);
    if (action) {
      if (!mayChange(work)) throw fail("forbidden", "You can view this chat but not change its limit");
      const input = await rc.body();
      const asked = work;
      // Two answers at once, from two windows, tell the chat one thing.
      await serial(`${asked.main.id} answer`, () => (action === "limit" ? setLimit : finish)(sessions, asked, input));
      work = await readWork(sessions, asked.main.id);
    }
    const limit = shownLimit(await readLimit(work.main.id));
    const wanted = Number(rc.url.searchParams.get("limit") ?? ENTRIES);
    const entries = Number.isSafeInteger(wanted) && wanted > 0 ? Math.min(wanted, ENTRIES_MAX) : ENTRIES;
    rc.json(200, action || rc.url.searchParams.get("brief") === "1" ? brief(work, limit) : await whole(work, limit, entries));
    return true;
  };

  let subscriptions: ({ dispose(): void | Promise<void> } | undefined)[] = [];
  return {
    routes,
    remoteAccess: localOnlyRemoteAccess([WORK_PACKAGE_ID]),
    onEnable() {
      active = true;
      if (!limits) return;
      subscriptions = [
        host.services.get(SERVER_TURN_STARTED_BUS)?.subscribe(({ sessionId }) => reviewed(sessionId)),
        host.services.get(SERVER_TURN_STOPPED_BUS)?.subscribe(settled),
      ];
    },
    // What ended while the server was down has nobody else to ask about it.
    async afterStart() {
      if (limits) for (const sessionId of await heldWorks()) settled({ sessionId });
    },
    // A question outlives a restart; one of a package that is off has no card.
    stopIngress() { stopping = true; },
    async onDisable() {
      active = false;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const subscription of subscriptions.splice(0)) await subscription?.dispose();
      if (!limits || stopping) return;
      const late = (error: unknown): void => console.warn("[polyth] work-progress: an open limit question was not taken back", error);
      for (const id of await heldWorks().catch((error) => { late(error); return []; })) await takeBack(id).catch(late);
    },
  };
}

export default (host: ServerPackageHost): ServerPackage => createWorkProgress(host);
