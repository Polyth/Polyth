import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import type { CalendarEventSummary, CalendarSource, ServerCalendarSources } from "@polyth/plugins";
import { isCoachTimeZone, localDateAt, localDayWindow } from "./home.ts";
import { COACH_CALENDARS_MAX, type CoachCalendarSelection, type CoachStore } from "./index.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachStoreResolver } from "./routes.ts";

/**
 * Calendars (README): an opt-in, read-only view of the caller's own calendar
 * accounts. Events live in memory for minutes and are never written anywhere.
 */

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

export interface CoachCalendarEvent extends CalendarEventSummary { sourceId: string; accountId: string }

export interface CoachCalendarDay {
  day: string;
  timeZone: string;
  events: CoachCalendarEvent[];
  unavailable: Array<{ sourceId: string; accountId: string }>;
  complete: boolean;
}

export interface CoachCalendarAvailable {
  sourceId: string;
  label: string;
  accounts: Array<{ id: string; label: string }>;
  unavailable?: true;
}

export interface CoachCalendarServiceDeps {
  /** Resolved lazily on every call; `undefined` when no calendar package is enabled. */
  registry(): ServerCalendarSources | undefined;
  now?: () => number;
  /** Timeout of one `accounts()` call. */
  accountsTimeoutMs?: number;
  /** Timeout of one `listEvents()` call. */
  eventsTimeoutMs?: number;
}

type Person = { userId: string; spaceId: string };

export const CALENDAR_CACHE_MS = 5 * 60_000;
/** A day with an account that could not be read is kept this long, so a source
 *  that is down costs one wait a minute, not one on every read. */
export const CALENDAR_FAILED_CACHE_MS = 60_000;
export const CALENDAR_CACHE_MAX = 64;
export const CALENDAR_DAYS_BACK = 31;
export const CALENDAR_DAYS_AHEAD = 366;
/** Events the agent sees in one read, over both days. */
export const CALENDAR_AGENT_EVENTS_MAX = 40;

const selectionKey = (item: CoachCalendarSelection): string => JSON.stringify([item.sourceId, item.accountId]);

/** Run `work` with a signal that aborts at `ms`; rejects with `unavailable` then. */
async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error("calendar source timed out"), { code: "unavailable" }));
    }, ms);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => work(controller.signal)), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** All-day events first, then by start. */
const byStart = (a: CoachCalendarEvent, b: CoachCalendarEvent): number => {
  if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
  const x = Date.parse(a.start);
  const y = Date.parse(b.start);
  return (Number.isFinite(x) && Number.isFinite(y) ? x - y : 0) || a.start.localeCompare(b.start);
};

export function createCoachCalendars(deps: CoachCalendarServiceDeps) {
  const now = deps.now ?? Date.now;
  const accountsMs = deps.accountsTimeoutMs ?? 4_000;
  const eventsMs = deps.eventsTimeoutMs ?? 5_000;
  const cache = new Map<string, { at: number; ttl: number; selection: string; value: CoachCalendarDay }>();
  const cacheKey = (projectId: string, day: string): string => JSON.stringify([projectId, day]);

  const drop = (projectId: string): void => {
    for (const key of [...cache.keys()]) if ((JSON.parse(key) as string[])[0] === projectId) cache.delete(key);
  };

  /** What this person is offered right now; a source that fails is `unavailable`. */
  const offered = async (person: Person, only?: ReadonlySet<string>): Promise<CoachCalendarAvailable[]> => {
    const sources = (deps.registry()?.list() ?? []).filter((source) => !only || only.has(source.id));
    return Promise.all(sources.map(async (source): Promise<CoachCalendarAvailable> => {
      try {
        const accounts = await within(accountsMs, () => source.accounts(person));
        return { sourceId: source.id, label: source.label, accounts: accounts.map((a) => ({ id: a.id, label: a.label })) };
      } catch {
        return { sourceId: source.id, label: source.label, accounts: [], unavailable: true };
      }
    }));
  };

  const overview = async (person: Person, store: CoachStore) => {
    const available = await offered(person);
    const selected = store.calendars().map((item) => {
      const source = available.find((entry) => entry.sourceId === item.sourceId);
      // A source that could not answer says nothing about its accounts.
      const missing = !source?.unavailable && !source?.accounts.some((a) => a.id === item.accountId);
      return { ...item, ...(missing ? { missing: true as const } : {}) };
    });
    return { available, selected };
  };

  const select = async (person: Person, projectId: string, store: CoachStore, input: unknown) => {
    if (!Array.isArray(input)) throw invalid("selected must be a list");
    if (input.length > COACH_CALENDARS_MAX) throw invalid(`at most ${COACH_CALENDARS_MAX} calendars`);
    const wanted: CoachCalendarSelection[] = [];
    const seen = new Set<string>();
    for (const raw of input) {
      const item = raw as Record<string, unknown> | null;
      const sourceId = item?.sourceId;
      const accountId = item?.accountId;
      if (typeof sourceId !== "string" || typeof accountId !== "string" || !sourceId || !accountId
        || sourceId.length > 200 || accountId.length > 400) throw invalid("each calendar needs a sourceId and an accountId");
      const entry = { sourceId, accountId };
      if (seen.has(selectionKey(entry))) throw invalid("calendars must not repeat");
      seen.add(selectionKey(entry));
      wanted.push(entry);
    }
    if (wanted.length) {
      const offers = await offered(person, new Set(wanted.map((item) => item.sourceId)));
      for (const item of wanted) {
        const ok = offers.find((o) => o.sourceId === item.sourceId)?.accounts.some((a) => a.id === item.accountId);
        if (!ok) throw invalid("that calendar is not available to you");
      }
    }
    store.setCalendars(wanted);
    drop(projectId);
    return overview(person, store);
  };

  const today = (store: CoachStore): { timeZone: string; key: string } => {
    const zone = store.profile().timeZone;
    const timeZone = isCoachTimeZone(zone) ? zone : "UTC";
    return { timeZone, key: localDateAt(now(), timeZone).key };
  };

  const parseDay = (raw: string, timeZone: string) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    if (!match) throw invalid("day must be YYYY-MM-DD");
    const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const probe = new Date(Date.UTC(y, m - 1, d));
    if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) throw invalid("day is not a date");
    const date = localDateAt(Date.UTC(y, m - 1, d, 12), "UTC");
    const offset = date.ordinal - localDateAt(now(), timeZone).ordinal;
    if (offset < -CALENDAR_DAYS_BACK || offset > CALENDAR_DAYS_AHEAD) throw invalid("day is out of range");
    return date;
  };

  const events = async (person: Person, projectId: string, store: CoachStore, day?: string): Promise<CoachCalendarDay> => {
    const { timeZone, key: todayKey } = today(store);
    const date = parseDay(day ?? todayKey, timeZone);
    const selected = store.calendars();
    if (!selected.length) return { day: date.key, timeZone, events: [], unavailable: [], complete: true };

    const signature = JSON.stringify(selected.map(selectionKey));
    const key = cacheKey(projectId, date.key);
    const hit = cache.get(key);
    if (hit && hit.selection === signature && now() - hit.at < hit.ttl) return hit.value;
    cache.delete(key);

    const window = localDayWindow(date, timeZone);
    const timeMin = new Date(window.start).toISOString();
    const timeMax = new Date(window.end).toISOString();
    const registry = deps.registry();
    const results = await Promise.all(selected.map(async (item) => {
      try {
        const source: CalendarSource | undefined = registry?.get(item.sourceId);
        if (!source) throw new Error("missing source");
        const read = await within(eventsMs, (signal) => source.listEvents(person, { accountId: item.accountId, timeMin, timeMax, signal }));
        return {
          item,
          events: read.events.map((event): CoachCalendarEvent => ({ ...event, sourceId: item.sourceId, accountId: item.accountId })),
          complete: read.complete !== false,
        };
      } catch {
        return { item, failed: true as const };
      }
    }));
    const merged: CoachCalendarEvent[] = [];
    const unavailable: Array<{ sourceId: string; accountId: string }> = [];
    let complete = true;
    for (const result of results) {
      if ("failed" in result) { unavailable.push({ ...result.item }); complete = false; continue; }
      merged.push(...result.events);
      if (!result.complete) complete = false;
    }
    merged.sort(byStart);
    const value: CoachCalendarDay = { day: date.key, timeZone, events: merged, unavailable, complete };
    // A day with a failed account is read again next time, not remembered.
    cache.set(key, { at: now(), ttl: unavailable.length ? CALENDAR_FAILED_CACHE_MS : CALENDAR_CACHE_MS, selection: signature, value });
    while (cache.size > CALENDAR_CACHE_MAX) cache.delete(cache.keys().next().value!);
    return value;
  };

  /** What `coach_read_context` shows: today and tomorrow, no ids, no labels. */
  const agentContext = async (person: Person, projectId: string, store: CoachStore) => {
    if (!store.calendars().length) return undefined;
    const { timeZone, key } = today(store);
    const [y, m, d] = key.split("-").map(Number) as [number, number, number];
    const next = localDateAt(Date.UTC(y, m - 1, d + 1, 12), "UTC").key;
    let budget = CALENDAR_AGENT_EVENTS_MAX;
    let complete = true;
    const lost = new Set<string>();
    const days: Array<{ day: string; events: Array<{ title: string; start: string; end: string; allDay: boolean; busy: boolean; status: string }> }> = [];
    // Both days at once: a slow source costs one wait, not two.
    const reads = await Promise.all([key, next].map((day) => events(person, projectId, store, day)));
    for (const read of reads) {
      const day = read.day;
      if (!read.complete) complete = false;
      for (const u of read.unavailable) lost.add(selectionKey(u));
      const shown = read.events.slice(0, budget);
      if (shown.length < read.events.length) complete = false;
      budget -= shown.length;
      days.push({
        day,
        events: shown.map((e) => ({
          title: e.title.length > 120 ? `${e.title.slice(0, 119)}…` : e.title,
          start: e.start, end: e.end, allDay: e.allDay, busy: e.busy, status: e.status,
        })),
      });
    }
    return { timeZone, days, unavailable: lost.size, complete };
  };

  return { overview, select, events, agentContext, drop, clear: () => cache.clear() };
}

export type CoachCalendars = ReturnType<typeof createCoachCalendars>;

/** `GET|PUT /api/personal-coach/calendars`, `GET /api/personal-coach/calendar-events`. */
export function personalCoachCalendarRoutes(service: CoachStoreResolver, calendars: CoachCalendars): RouteHandler {
  const personOf = (space: SpaceContext): Person => ({ userId: space.userId, spaceId: space.spaceId });
  return async (request) => {
    const { path, method } = request;
    const isList = path === "/api/personal-coach/calendars" && (method === "GET" || method === "PUT");
    const isEvents = path === "/api/personal-coach/calendar-events" && method === "GET";
    if (!isList && !isEvents) return false;
    const projectId = await coachProjectIdOf(request, service);
    const store = await service.forProject(request.space, projectId);
    const person = personOf(request.space);
    if (isEvents) {
      const day = request.url.searchParams.get("day");
      request.json(200, await calendars.events(person, projectId, store, day === null || day === "" ? undefined : day));
    } else if (method === "GET") {
      request.json(200, await calendars.overview(person, store));
    } else {
      request.json(200, await calendars.select(person, projectId, store, (await request.body()).selected));
    }
    return true;
  };
}
