// The server half: one set of routes for any standing conversation. The owner
// opens its book (which chats it ran in, which entries are its own, in whose
// time zone); this reads, merges and searches it. Nothing here stores anything.
import type { JsonObject, RouteHandler, RouteRequest, SaidCursor, SaidMessage, SaidSearchPage, SessionProjection, SessionService } from "@polyth/contracts";
import type {
  StandingContentsDto, StandingDayDto, StandingDayEntriesDto, StandingEntryDto, StandingHitDto, StandingSearchDto,
} from "@polyth/contracts/standing";
import {
  findWords, foldedText, markWords, plainLine, searchTerms, type FoldedText, type WordsFound,
} from "@polyth/session/search-text";
import { dayOf, isDay, isMonth, isTimeZone, monthOf, shiftDay, shiftMonth, startOfDay } from "./days.ts";
import { matterDto, readMatters, withMatters, type MatterSessions, type StandingMatter, type StandingMatters } from "./matters.ts";
import { checkResult } from "./resultKinds.ts";
import { resultDto } from "./results.ts";
import { wordId } from "./words.ts";

export * from "./matters.ts";
export * from "./matterTools.ts";
export * from "./matterTell.ts";
export * from "./remind.ts";
export * from "./resultKinds.ts";
export { openResults, resultDto, RESULTS_MAX, type ResultStore, type StandingResult } from "./results.ts";

/** An entry of the owner's own. */
export interface StandingRecord extends StandingEntryDto {
  /** What a search reads, when it is not `text`. Never sent to the browser. */
  words?: string;
}

/** One person's conversation with one counterpart, opened for one request. */
export interface StandingBook {
  /** Days are cut in this time zone. */
  timeZone: string;
  /** Every chat it ever ran in that the reader may open, in any order. */
  sessions: readonly string[];
  /** The owner's own entries with from <= at < to, in any order. With `use`
   *  they are not shown: `data` may be left out, and for a search also the
   *  entries that have no words. */
  records?(range: { from: number; to: number; use?: "count" | "search" }): readonly StandingRecord[] | Promise<readonly StandingRecord[]>;
  /** When the owner's first entry was made; null or absent when it has none. */
  recordsSince?: number | null;
  /** What to add to the lines of these days, and of the weeks (`week:<Monday>`)
   *  and months (`month:YYYY-MM`) they are in. */
  facts?(range: { from: string; to: string; days: readonly string[] }): {
    days?: Record<string, JsonObject>;
    spans?: Record<string, JsonObject>;
  };
  /** How far the person has read. */
  seen?: { at(): number | null | undefined; set(at: number): void | Promise<void> };
  /** What branched off it: the records of `openMatters` and the owner's way to
   *  begin one. The base reads each chat with the reader's own rights. */
  matters?: StandingMatters;
}

export interface StandingRoutesOptions {
  /** Where the routes live, inside the owner's own prefix: `/api/<package>/standing`. */
  prefix: string;
  /** The conversation this request asks for; null when there is none for this person. */
  open(request: RouteRequest): Promise<StandingBook | null>;
  /** The reader's own scoped sessions (`host.forSpace(request.space).sessions`). */
  sessions(request: RouteRequest): Pick<SessionService, "said" | "searchSaid" | "saidDays"> & Partial<Pick<SessionService, "snapshot" | "send">>;
  now?(): number;
}

type Sessions = ReturnType<StandingRoutesOptions["sessions"]>;

/** A page of contents holds whole months and at least this many days, if there are as many. */
const PAGE_DAYS = 45;
/** Empty months are skipped, but one request never walks further than this. */
const PAGE_MONTHS = 36;
const DAYS_PER_READ = 31;
const HITS = 30;
/** Days shown open at once, and the entries after which no further one is added. */
const OPEN_DAYS = 3;
const OPEN_ENTRIES = 200;
/** Words of one query looked for apart, and how many hits of each are weighed. */
const APART_WORDS = 5;
const APART_HITS = 500;
const APART_SHOWN = 60;
/** Newest entries of the owner's own that one search reads, of those that have words. */
const SEARCH_RECORDS = 10_000;
/** Messages read at once, and how many times, to list one side's words. */
const LIST_MESSAGES = 200;
const LIST_READS = 10;
const EXCERPT = 160;

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

/** Messages as entries: a remark made on the way to an answer folds behind it. */
export function wordEntries(messages: readonly SaidMessage[]): StandingEntryDto[] {
  const entries: StandingEntryDto[] = [];
  const waiting = new Map<string, SaidMessage[]>();
  const entry = (message: SaidMessage, asides: readonly SaidMessage[] = []): StandingEntryDto => ({
    id: wordId(message.sessionId, message.id),
    kind: message.role === "user" ? "you" : "them",
    at: message.time,
    text: message.text,
    said: { sessionId: message.sessionId, seq: message.seq },
    ...(message.clientOperationId ? { clientId: message.clientOperationId } : {}),
    ...(message.attachments?.length ? { attachments: message.attachments } : {}),
    ...(asides.length ? { asides: asides.map((aside) => aside.text) } : {}),
  });
  for (const message of messages) {
    if (message.aside) {
      waiting.set(message.sessionId, [...(waiting.get(message.sessionId) ?? []), message]);
      continue;
    }
    if (message.role === "user") { entries.push(entry(message)); continue; }
    entries.push(entry(message, waiting.get(message.sessionId)));
    waiting.delete(message.sessionId);
  }
  // The answer fell on the next day: the remark is all this day has of it.
  for (const left of waiting.values()) entries.push(...left.map((message) => entry(message)));
  return entries.sort(byTime);
}

const byTime = (a: { at: number; id: string }, b: { at: number; id: string }): number => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** What was taken from the person's words while they were being answered (a
 *  kept fact, a logged measure) stands under the answer: the answer comes
 *  first, and the note that arrives with it pushes nothing down. */
export function underAnswers(entries: readonly StandingEntryDto[]): StandingEntryDto[] {
  const notes = new Map<StandingEntryDto, StandingEntryDto[]>();
  const moved = new Set<StandingEntryDto>();
  entries.forEach((record, index) => {
    if (record.kind === "you" || record.kind === "them" || !record.said?.seq) return;
    const { sessionId, seq } = record.said;
    const asked = entries.findIndex((entry) => entry.kind === "you" && entry.said?.sessionId === sessionId && entry.said.seq === seq);
    if (asked < 0 || asked > index) return;
    let answer: StandingEntryDto | undefined;
    for (const entry of entries.slice(asked + 1)) {
      if (entry.said?.sessionId !== sessionId) continue;
      if (entry.kind === "you") break;
      if (entry.kind === "them") answer = entry;
    }
    if (!answer || answer.at < record.at) return;
    moved.add(record);
    notes.set(answer, [...(notes.get(answer) ?? []), record]);
  });
  return moved.size ? entries.flatMap((entry) => (moved.has(entry) ? [] : [entry, ...(notes.get(entry) ?? [])])) : [...entries];
}

const recordsIn = async (book: StandingBook, from: number, to: number, use?: "count" | "search"): Promise<readonly StandingRecord[]> =>
  (await book.records?.({ from, to, ...(use ? { use } : {}) }) ?? []).filter((record) => record.at >= from && record.at < to);

async function daysIn(book: StandingBook, sessions: Sessions, from: number, to: number): Promise<StandingDayDto[]> {
  const [said, records] = await Promise.all([
    book.sessions.length ? sessions.saidDays!({ sessionIds: book.sessions, from, to, timeZone: book.timeZone }) : [],
    recordsIn(book, from, to, "count"),
  ]);
  const days = new Map<string, StandingDayDto>();
  const touch = (day: string, first: number, last: number, kind: string, n: number): StandingDayDto => {
    const found = days.get(day) ?? { day, from: first, to: last, kinds: {} };
    found.from = Math.min(found.from, first);
    found.to = Math.max(found.to, last);
    if (n) found.kinds[kind] = (found.kinds[kind] ?? 0) + n;
    days.set(day, found);
    return found;
  };
  for (const item of said) {
    const day = touch(item.day, item.from, item.to, "you", item.user);
    touch(item.day, item.from, item.to, "them", item.assistant);
    if (item.gist) day.gist = item.gist;
  }
  for (const record of records) {
    const day = touch(dayOf(record.at, book.timeZone), record.at, record.at, record.kind, 1);
    if (record.kind === "you" && !day.gist && record.text) day.gist = plainLine(record.text, EXCERPT);
  }
  return [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

/** When something was last there before a moment, or null at the beginning. */
async function newestBefore(book: StandingBook, sessions: Sessions, at: number): Promise<number | null> {
  const said = book.sessions.length ? await sessions.said!({ sessionIds: book.sessions, to: at, limit: 1 }) : null;
  const words = said?.messages.at(-1)?.time ?? null;
  // The owner tells only where its entries begin: somewhere after that there may be one.
  const records = typeof book.recordsSince === "number" && book.recordsSince < at ? at - 1 : null;
  return words === null ? records : records === null ? words : Math.max(words, records);
}

export async function standingContents(book: StandingBook, sessions: Sessions, now: number, before?: string | null): Promise<StandingContentsDto> {
  const today = dayOf(now, book.timeZone);
  const days: StandingDayDto[] = [];
  let month = before ? shiftMonth(before, -1) : monthOf(today);
  let older: number | null = null;
  for (let step = 0; step < PAGE_MONTHS; step += 1) {
    const from = startOfDay(`${month}-01`, book.timeZone);
    days.unshift(...await daysIn(book, sessions, from, startOfDay(`${shiftMonth(month, 1)}-01`, book.timeZone)));
    older = await newestBefore(book, sessions, from);
    if (older === null || days.length >= PAGE_DAYS) break;
    month = monthOf(dayOf(older, book.timeZone));
  }
  const facts = days.length
    ? book.facts?.({ from: days[0]!.day, to: days.at(-1)!.day, days: days.map((day) => day.day) })
    : undefined;
  for (const day of days) {
    const own = facts?.days?.[day.day];
    if (own) day.facts = own;
  }
  const seenAt = book.seen?.at();
  return {
    timeZone: book.timeZone,
    today,
    now,
    days,
    ...(facts?.spans ? { spans: facts.spans } : {}),
    before: older === null ? null : month,
    ...(typeof seenAt === "number" ? { seenAt } : {}),
    ...(before ? {} : { open: await openDays(book, sessions, days, seenAt) }),
  };
}

/** What a returning person sees without a tap: the last day that holds
 *  something, and the days before it with news they have not read. */
async function openDays(book: StandingBook, sessions: Sessions, days: readonly StandingDayDto[], seenAt: number | null | undefined): Promise<StandingDayEntriesDto[]> {
  const open: StandingDayEntriesDto[] = [];
  let entries = 0;
  for (const day of [...days].reverse()) {
    const news = typeof seenAt === "number" && day.to > seenAt && Object.keys(day.kinds).some((kind) => kind !== "you");
    if (open.length && (!news || open.length >= OPEN_DAYS || entries >= OPEN_ENTRIES)) break;
    open.unshift(await standingDay(book, sessions, day.day));
    entries += open[0]!.entries.length;
  }
  return open;
}

export async function standingDay(book: StandingBook, sessions: Sessions, day: string): Promise<StandingDayEntriesDto> {
  const from = startOfDay(day, book.timeZone);
  const to = startOfDay(shiftDay(day, 1), book.timeZone);
  const messages: SaidMessage[] = [];
  if (book.sessions.length) {
    let before: SaidCursor | undefined;
    do {
      const page = await sessions.said!({ sessionIds: book.sessions, from, to, limit: 500, ...(before ? { before } : {}) });
      messages.unshift(...page.messages);
      before = page.before ?? undefined;
    } while (before);
  }
  const records = (await recordsIn(book, from, to)).map(({ words: _words, ...record }) => record);
  return { day, entries: underAnswers([...wordEntries(messages), ...records].sort(byTime)) };
}

/** Where a page of hits ended, in each of its three sources. */
interface SearchCursor { you?: SaidCursor; them?: SaidCursor; own?: { at: number; id: string } }

const encodeCursor = (cursor: SearchCursor): string => Buffer.from(JSON.stringify(cursor)).toString("base64url");

function decodeCursor(value: string): SearchCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as SearchCursor;
    const said = (at: unknown): SaidCursor | undefined => {
      const item = at as Partial<SaidCursor> | undefined;
      return item && Number.isFinite(item.time) && typeof item.sessionId === "string" && Number.isSafeInteger(item.seq)
        ? { time: item.time!, sessionId: item.sessionId, seq: item.seq! } : undefined;
    };
    const you = said(parsed.you);
    const them = said(parsed.them);
    const own = parsed.own && Number.isFinite(parsed.own.at) && typeof parsed.own.id === "string" ? { at: parsed.own.at, id: parsed.own.id } : undefined;
    return { ...(you ? { you } : {}), ...(them ? { them } : {}), ...(own ? { own } : {}) };
  } catch {
    throw invalid("before is not a cursor of this search");
  }
}

export interface StandingSearchInput {
  q: string;
  /** Only these kinds; absent or empty means every kind. */
  kinds?: readonly string[];
  /** Civil days, both included. */
  from?: string;
  to?: string;
  before?: string;
  limit?: number;
}

/** An entry of the owner's own beside the words a search reads in it. */
type ReadRecord = StandingRecord & FoldedText;

/** Words that no one entry holds together, but one day does: a talk goes on
 *  over many short messages, and that is how it is remembered. Newest first. */
async function wordsOfOneDay(
  book: StandingBook, sessions: Sessions, terms: readonly string[], records: readonly ReadRecord[], from: number, to: number,
): Promise<StandingHitDto[]> {
  if (terms.length < 2 || terms.length > APART_WORDS) return [];
  const found = await Promise.all(terms.map(async (term): Promise<StandingHitDto[]> => {
    const said = book.sessions.length
      ? await sessions.searchSaid!({ sessionIds: book.sessions, q: `"${term}"`, from, to, limit: APART_HITS })
      : null;
    const own = findWords(records, [term]);
    return [
      ...(said && !said.close ? said.hits : []).map((hit) => ({
        id: wordId(hit.sessionId, hit.id), kind: hit.role === "user" ? "you" : "them", at: hit.time,
        day: dayOf(hit.time, book.timeZone), snippet: hit.snippet, ranges: [],
      })),
      ...(own.close ? [] : own.items).map((record) => ({
        id: record.id, kind: record.kind, at: record.at, day: dayOf(record.at, book.timeZone),
        snippet: own.excerpt(record.text, EXCERPT).snippet, ranges: [],
      })),
    ];
  }));
  const days = found.map((hits) => new Set(hits.map((hit) => hit.day)));
  const shared = new Set([...days[0]!].filter((day) => days.every((set) => set.has(day))));
  const hits = new Map<string, StandingHitDto>();
  for (const hit of found.flat()) if (shared.has(hit.day) && !hits.has(hit.id)) hits.set(hit.id, hit);
  return [...hits.values()]
    .map((hit) => ({ ...hit, ranges: markWords(hit.snippet, terms) }))
    .sort((a, b) => byTime(b, a));
}

export async function standingSearch(book: StandingBook, sessions: Sessions, now: number, input: StandingSearchInput): Promise<StandingSearchDto> {
  const terms = searchTerms(input.q);
  const limit = input.limit ?? HITS;
  const wanted = input.kinds?.length ? new Set(input.kinds) : null;
  const wants = (kind: string): boolean => !wanted || wanted.has(kind);
  const from = input.from ? startOfDay(input.from, book.timeZone) : 0;
  const to = input.to ? startOfDay(shiftDay(input.to, 1), book.timeZone) : now + 1;
  const after = input.before ? decodeCursor(input.before) : {};

  // The person's words and the counterpart's are counted apart, for the filters.
  const said = async (kind: "you" | "them"): Promise<SaidSearchPage> => {
    if (!book.sessions.length || (!terms.length && !wanted?.has(kind))) return { hits: [], total: 0, before: null };
    const role = kind === "you" ? "user" as const : "assistant" as const;
    if (!terms.length) return wordsOf(role, after[kind]);
    const before = after[kind];
    return sessions.searchSaid!({
      sessionIds: book.sessions, q: input.q, role, from, to, limit: wants(kind) ? limit : 1, ...(before ? { before } : {}),
    });
  };
  /** One side's words as they were said, newest first; how many there are in all is not counted. */
  const wordsOf = async (role: "user" | "assistant", start: SaidCursor | undefined): Promise<SaidSearchPage> => {
    const hits: SaidSearchPage["hits"] = [];
    let before = start;
    for (let read = 0; read < LIST_READS && hits.length <= limit; read += 1) {
      const page = await sessions.said!({ sessionIds: book.sessions, from, to, limit: LIST_MESSAGES, ...(before ? { before } : {}) });
      for (const { id, sessionId, seq, time, text, aside, role: by } of [...page.messages].reverse()) {
        if (by === role && !aside && text.trim()) hits.push({ id, sessionId, seq, role, time, snippet: plainLine(text, EXCERPT), ranges: [] });
      }
      before = page.before ?? undefined;
      if (!before) break;
    }
    const last = hits[limit - 1];
    return { hits: hits.slice(0, limit), total: 0, before: last && (before || hits.length > limit) ? { time: last.time, sessionId: last.sessionId, seq: last.seq } : null };
  };
  const [you, them, all] = await Promise.all([said("you"), said("them"), recordsIn(book, from, to, terms.length ? "search" : "count")]);
  // Without words to look for, the entries of the chosen kinds are listed.
  const listed = ({ kind, data }: StandingRecord): boolean => !data?.trace && (wanted ? wanted.has(kind) : kind !== "you" && kind !== "them");
  const records = all.filter((record) => (terms.length ? record.words ?? record.text : listed(record)))
    .sort((a, b) => byTime(b, a)).slice(0, SEARCH_RECORDS)
    .map((record): ReadRecord => ({ ...record, ...foldedText(plainLine(record.words ?? record.text ?? "", Number.MAX_SAFE_INTEGER)) }));
  const own: WordsFound<ReadRecord> = terms.length ? findWords(records, terms) : { ...findWords([], []), items: records };

  const kinds: Record<string, number> = {};
  const add = (kind: string, n: number): void => { if (n) kinds[kind] = (kinds[kind] ?? 0) + n; };
  if (!you.close) add("you", you.total);
  if (!them.close) add("them", them.total);
  if (!own.close) for (const record of own.items) add(record.kind, 1);
  const total = Object.values(kinds).reduce((sum, n) => sum + n, 0);

  let close: string[] = [];
  if (!total && terms.length) {
    const apart = await wordsOfOneDay(book, sessions, terms, records, from, to);
    if (apart.length) {
      for (const hit of apart) add(hit.kind, 1);
      return { hits: apart.filter((hit) => wants(hit.kind)).slice(0, APART_SHOWN), total: apart.length, kinds, before: null, apart: true };
    }
    // Nothing as typed anywhere: the nearest words, from the talk and from the entries.
    close = [...new Set([...(you.close?.words ?? []), ...(them.close?.words ?? []), ...(own.close ?? [])])].slice(0, 3);
  }
  // What only the nearest words found is shown when nothing at all matched as typed.
  const usable = (page: { close?: unknown }): boolean => !page.close || close.length > 0;

  interface Found { hit: StandingHitDto; source: keyof SearchCursor; cursor: SaidCursor | { at: number; id: string } }
  const found: Found[] = [];
  for (const [kind, page] of [["you", you], ["them", them]] as const) {
    if (!wants(kind) || !usable(page)) continue;
    for (const hit of page.hits) {
      found.push({
        source: kind,
        cursor: { time: hit.time, sessionId: hit.sessionId, seq: hit.seq },
        hit: { id: wordId(hit.sessionId, hit.id), kind, at: hit.time, day: dayOf(hit.time, book.timeZone), snippet: hit.snippet, ranges: hit.ranges },
      });
    }
  }
  const last = after.own;
  const left = usable(own) ? own.items.filter((record) => wants(record.kind) && (!last || byTime(record, last) < 0)) : [];
  for (const record of left.slice(0, limit)) {
    found.push({
      source: "own", cursor: { at: record.at, id: record.id },
      hit: { id: record.id, kind: record.kind, at: record.at, day: dayOf(record.at, book.timeZone), ...own.excerpt(record.text, EXCERPT) },
    });
  }
  found.sort((a, b) => byTime(b.hit, a.hit));
  const page = found.slice(0, limit);
  const next: SearchCursor = { ...after };
  for (const item of page) Object.assign(next, { [item.source]: item.cursor });
  const more = found.length > page.length || left.length > limit
    || (wants("you") && usable(you) && you.before !== null) || (wants("them") && usable(them) && them.before !== null);

  return {
    hits: page.map((item) => item.hit),
    total,
    kinds,
    before: more && page.length ? encodeCursor(next) : null,
    ...(close.length ? { close: { words: close } } : {}),
  };
}

const MATTER_ACT = /^matters\/([^/]+)\/(close|reopen|mute|unmute|results|choose)$/;
const MATTER_PAGE = /^matters\/([^/]+)$/;
const IDS_PER_READ = 100;
const MATTER_TEXT = 20_000;

/** An owner whose sessions cannot be asked one by one shows no matters. */
const mattersOf = (sessions: Sessions): MatterSessions => ({
  snapshot: async (id) => {
    if (!sessions.snapshot) throw invalid("matters need the reader's sessions");
    return sessions.snapshot(id);
  },
  ...(sessions.said ? { said: (query) => sessions.said!(query) } : {}),
});

const optionalText = (value: unknown, name: string, max: number): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > max) throw invalid(`${name} must be a text of at most ${max} characters`);
  return value.trim() || undefined;
};

/** A version by the person's hand, or their choice among options. */
async function resultRoute(
  request: RouteRequest, what: "results" | "choose", { id, sessionId }: StandingMatter, session: SessionProjection,
  { results, kinds }: StandingMatters, send: Sessions["send"], now: number,
): Promise<void> {
  const body = await request.body();
  const newest = results.list(id).at(-1);
  if (!newest) { request.json(404, { error: "not-found" }); return; }
  const on = optionalText(what === "results" ? body.from : body.result, what === "results" ? "from" : "result", 80);
  if (on !== newest.id) { request.json(409, { error: "conflict", newest: resultDto(newest) }); return; }
  if (what === "results") {
    // An older version taken back may be of another kind than the newest.
    const { kind, value } = checkResult(optionalText(body.kind, "kind", 40) ?? newest.kind, body.value, kinds);
    request.json(201, resultDto(results.add(id, { at: now, kind, value, sentence: newest.sentence, by: "person" }, newest.id)));
    return;
  }
  const items = newest.kind === "options" && Array.isArray(newest.value.items) ? newest.value.items as JsonObject[] : [];
  const option = items.find((item) => item.id === body.option);
  if (!option) throw invalid("option is not one of this result");
  // An open question takes the answer itself, from the page: a message would wait behind it.
  const asked = !!session.attention?.questions || session.status === "waiting";
  // The person's words for it; without them the option speaks for itself.
  const words = optionalText(body.words, "words", 500);
  if (words && !words.includes(String(option.title))) throw invalid("words must name the option");
  if (!asked) {
    if (!send) throw invalid("a choice needs the reader's sessions");
    // Another choice than the one it works on: it must not go on with the first.
    const changed = !!newest.value.chosen && newest.value.chosen !== option.id && session.status === "working";
    await send(sessionId, { text: words ?? String(option.title), ...(changed ? { delivery: "interrupt" as const } : {}) });
  }
  const chosen = results.mark(id, newest.id, (result) => ({ ...result, value: { ...result.value, chosen: String(option.id) } }));
  request.json(200, { result: resultDto(chosen), said: !asked });
}

async function matterRoute(request: RouteRequest, what: string, matters: StandingMatters, sessions: MatterSessions, send: Sessions["send"], now: number): Promise<void> {
  const act = MATTER_ACT.exec(what) ?? MATTER_PAGE.exec(what);
  if (act) {
    // Known in this conversation, and one whose chat this reader may open.
    const id = decodeURIComponent(act[1]!);
    const matter = matters.list().find((one) => one.id === id);
    const session = matter && await sessions.snapshot(matter.sessionId).catch(() => null);
    if (!matter || !session) { request.json(404, { error: "not-found" }); return; }
    if (!act[2]) {
      const [open] = await readMatters(matters, sessions, now, { ids: new Set([id]) });
      request.json(200, { matter: matterDto(open?.matter ?? matter), results: matters.results.list(id).map(resultDto) });
      return;
    }
    if (act[2] === "results" || act[2] === "choose") {
      await resultRoute(request, act[2], matter, session, matters, send, now);
      return;
    }
    request.json(200, matterDto(act[2] === "close" ? matters.close(id, now)
      : act[2] === "reopen" ? matters.reopen(id)
        : matters.mute(id, act[2] === "mute", now)));
    return;
  }
  if (request.method === "GET") {
    // Those that ended long ago come only when an entry on the page asks for them.
    const ids = request.url.searchParams.getAll("id");
    if (ids.length > IDS_PER_READ) throw invalid(`at most ${IDS_PER_READ} ids`);
    const open = await readMatters(matters, sessions, now, ids.length ? { ids: new Set(ids) } : undefined);
    request.json(200, {
      // The page may not hold an archived chat: its record says that it is over.
      matters: open.map(({ matter, session }) =>
        matterDto(session.status === "archived" && matter.closedAt === undefined ? { ...matter, closedAt: session.updatedAt ?? now } : matter)),
    });
    return;
  }
  const body = await request.body();
  const text = optionalText(body.text, "text", MATTER_TEXT);
  if (!text) throw invalid("text is what to do");
  const title = optionalText(body.title, "title", 200);
  const from = optionalText(body.from, "from", 200);
  request.json(201, await matters.start({ text, ...(title ? { title } : {}), ...(from ? { from } : {}) }));
}

/**
 * The routes of one standing conversation, for the owner to mount among its own:
 *
 *   GET  <prefix>/contents?before=YYYY-MM       the days, whole months at a time
 *   GET  <prefix>/day?day=YYYY-MM-DD[&day=…]    everything on those days
 *   GET  <prefix>/search?q=&kind=&from=&to=     the whole history, newest first
 *   POST <prefix>/seen {at}                     how far the person has read
 *
 * and for an owner with matters:
 *
 *   GET  <prefix>/matters                       every one the reader may open
 *   POST <prefix>/matters {text, title?, from?} the person begins one
 *   GET  <prefix>/matters?id=…                  these ones, however old
 *   POST <prefix>/matters/<id>/close|reopen     put it away, take it back
 *   POST <prefix>/matters/<id>/mute|unmute      no reminders of it, and again
 *   GET  <prefix>/matters/<id>                  it and the versions of its result
 *   POST <prefix>/matters/<id>/results {from, value, kind?}  a version by hand
 *   POST <prefix>/matters/<id>/choose {result, option, words?}     one of the options
 */
export function standingRoutes(options: StandingRoutesOptions): RouteHandler {
  const now = options.now ?? Date.now;
  return async (request) => {
    if (!request.path.startsWith(`${options.prefix}/`)) return false;
    const what = request.path.slice(options.prefix.length + 1);
    const reads = request.method === "GET" && (what === "contents" || what === "day" || what === "search");
    const ofMatters = what === "matters" ? request.method === "GET" || request.method === "POST"
      : request.method === "POST" ? MATTER_ACT.test(what) : request.method === "GET" && MATTER_PAGE.test(what);
    if (!reads && !ofMatters && !(request.method === "POST" && what === "seen")) return false;

    const opened = await options.open(request);
    if (!opened || (ofMatters && !opened.matters)) { request.json(404, { error: "not-found" }); return true; }
    if (ofMatters) {
      const own = options.sessions(request);
      await matterRoute(request, what, opened.matters!, mattersOf(own), own.send && ((id, input, admission) => own.send!(id, input, admission)), now());
      return true;
    }
    const book = reads && opened.matters ? await withMatters(opened, mattersOf(options.sessions(request)), now()) : opened;
    if (!isTimeZone(book.timeZone)) throw invalid("unknown time zone");
    const query = request.url.searchParams;

    if (what === "seen") {
      const at = Number((await request.body()).at);
      if (!Number.isFinite(at) || at <= 0) throw invalid("at must be a time");
      await book.seen?.set(Math.min(at, now()));
      request.json(200, { ok: true });
      return true;
    }
    const sessions = options.sessions(request);
    if (what === "contents") {
      const before = query.get("before");
      if (before !== null && !isMonth(before)) throw invalid("before must be a month");
      request.json(200, await standingContents(book, sessions, now(), before));
      return true;
    }
    if (what === "day") {
      const days = [...new Set(query.getAll("day"))];
      if (!days.length || days.length > DAYS_PER_READ || !days.every(isDay)) throw invalid(`day must be 1 to ${DAYS_PER_READ} dates`);
      request.json(200, { days: await Promise.all(days.map((day) => standingDay(book, sessions, day))) });
      return true;
    }
    const from = query.get("from");
    const to = query.get("to");
    if ((from !== null && !isDay(from)) || (to !== null && !isDay(to))) throw invalid("from and to must be dates");
    const q = (query.get("q") ?? "").trim();
    if (q.length > 200) throw invalid("the search is too long");
    const limit = Math.max(1, Math.min(Number(query.get("limit") ?? HITS) || HITS, 100));
    request.json(200, await standingSearch(book, sessions, now(), {
      q, limit, kinds: query.getAll("kind").slice(0, 40),
      ...(from ? { from } : {}), ...(to ? { to } : {}), ...(query.get("before") ? { before: query.get("before")! } : {}),
    }));
    return true;
  };
}
