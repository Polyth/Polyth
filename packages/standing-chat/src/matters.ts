// Matters: what branched off a standing conversation. This keeps the records
// (that it branched off, what it last said about itself) and joins them with
// the chats they belong to on every read. Node-only.
import { randomInt } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { SessionProjection, SessionService } from "@polyth/contracts";
import type { StandingMatterDto } from "@polyth/contracts/standing";
import { atomicWriteSync } from "@polyth/plugins/atomic-write";
import { plainLine } from "@polyth/session/search-text";
import { dayOf } from "./days.ts";
import { openResults, type ResultStore } from "./results.ts";
import { resultWords, type ResultKind } from "./resultKinds.ts";
import { laterAt, planReminder, remindsOf, type MatterTold, type RemindClock, type RemindMatter, type RemindNotice, type RemindPlan, type RemindState } from "./remind.ts";
import { turnOf } from "./turn.ts";
import type { StandingBook, StandingRecord } from "./server.ts";

export { isMatterPurpose, matterPurpose, turnOf } from "./turn.ts";

/** A record as it is kept: the shown one and marks of the server's own. */
export interface StandingMatter extends StandingMatterDto {
  /** The person's move that `spokeAt` already tells of. */
  move?: string;
  /** The turn in which it last said something: `line` and `said` are about that one. */
  saidTurn?: number;
  /** It was over when its chat was last asked. */
  rest?: boolean;
  /** The turn of the conversation that began it. */
  begun?: MatterBeginning;
  /** What the person was told of the state it is in. */
  told?: MatterTold;
  /** When its last reminders were heard. */
  sounds?: number[];
  /** When the person last opened it, as far as reminders know. */
  lookedAt?: number;
}
export interface MatterBeginning { sessionId: string; turn: number }

export interface MatterStart {
  /** What to do, in the words it is asked with. */
  text: string;
  title?: string;
  from?: string;
  /** Present when the counterpart began it, not the person. */
  begun?: MatterBeginning;
}

export interface MatterSaying {
  line: string;
  said?: StandingMatterDto["said"];
  until?: number;
  /** The turn it is said in. */
  turn?: number;
}

export interface MatterStore {
  list(): readonly StandingMatter[];
  /** The record of a chat; null when it is not one of this conversation's. */
  bySession(sessionId: string): StandingMatter | null;
  add(input: Omit<MatterStart, "text"> & { sessionId: string; title: string; asked?: string; at: number }): StandingMatter;
  say(sessionId: string, saying: MatterSaying): StandingMatter;
  close(id: string, at: number): StandingMatter;
  reopen(id: string): StandingMatter;
  /** It became the person's move, or stopped being it (`move` undefined). */
  moved(changes: ReadonlyArray<{ id: string; move?: string; spokeAt?: number; rest?: boolean }>): void;
  /** Kept before a reminder goes out: rather one lost than two sent. */
  told(changes: RemindPlan["told"]): void;
  /** «Пізніше» on the notice of that moment; false when it is no longer about anything. */
  later(notice: number, clock: RemindClock): boolean;
  looked(ids: readonly string[], at: number): void;
  mute(id: string, muted: boolean, at: number): StandingMatter;
  /** What each of them brought. */
  results: ResultStore;
  /** Take back a record whose chat never began. */
  drop(id: string): void;
  /** One after another, for work that counts first and adds after. */
  inTurn<T>(work: () => Promise<T>): Promise<T>;
}

/** What the routes and the tools need of one conversation's matters. */
export interface StandingMatters extends MatterStore {
  /** The owner's: it makes the chat with its own route, profile and rights. */
  start(input: MatterStart): Promise<StandingMatterDto>;
  /** Kinds of results of its own, before the base's. */
  kinds?: readonly ResultKind[];
}

export const MATTER_LINE = 160;
const TITLE = 60;
const TITLE_WORDS = 5;
const MATTERS_MAX = 2_000;
const SOUNDS_KEPT = 4;
const FROM_MAX = 200;

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });
const notFound = (): Error => fail("not-found", "there is no such matter in this conversation");

/** The first sentence of some words, as one plain line. */
export function firstSentence(text: string, max = MATTER_LINE): string {
  const line = plainLine(text, 2_000);
  const end = /^.{8,}?[.!?…](?=\s|$)/u.exec(line)?.[0] ?? line;
  return plainLine(end, max);
}

/** A name when none was given: the first words of what was asked. */
export function matterTitle(text: string): string {
  const words = firstSentence(text, 400).replace(/[.!?…,:;]+$/u, "").split(" ");
  const kept = words.slice(0, TITLE_WORDS);
  if (words.length > TITLE_WORDS) {
    // A clause just begun, or a small word that leads to the next one, says nothing without what was cut.
    const comma = kept.findIndex((word) => word.endsWith(","));
    if (comma >= 2 && kept.length - comma <= 3) kept.length = comma + 1;
    while (kept.length > 2 && /^\p{L}{1,3}$/u.test(kept.at(-1)!)) kept.pop();
  }
  return plainLine(kept.join(" ").replace(/[.!?…,:;]+$/u, ""), TITLE);
}

const isMatter = (value: unknown): value is StandingMatter => {
  const row = value as Partial<StandingMatter> | null;
  return !!row && typeof row === "object" && typeof row.id === "string" && typeof row.sessionId === "string"
    && typeof row.title === "string" && Number.isFinite(row.at) && Number.isFinite(row.spokeAt);
};

const newId = (): string => {
  let id = "matter_";
  for (let index = 0; index < 12; index += 1) id += randomInt(36).toString(36);
  return id;
};

const queues = new Map<string, Promise<unknown>>();

/** The records of one conversation. The owner gives the file, inside its own
 *  folder of that Space (and person). Every change reads the file, changes it
 *  and replaces it in one step, so several handles on it never lose a write. */
export function openMatters(file: string): MatterStore {
  const results = openResults(file.replace(/(\.json)?$/, ".results"));
  let known: { stamp: string; matters: readonly StandingMatter[] } | null = null;

  const read = (): readonly StandingMatter[] => {
    let stamp: string;
    try {
      const { mtimeMs, size, ino } = statSync(file);
      stamp = `${mtimeMs}:${size}:${ino}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw fail("unavailable", "matters cannot be read");
    }
    if (known?.stamp === stamp) return known.matters;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { matters?: unknown };
      if (!Array.isArray(parsed.matters) || !parsed.matters.every(isMatter)) throw new Error("unexpected shape");
      known = { stamp, matters: parsed.matters };
      return known.matters;
    } catch (error) {
      // Never written over: it may still be repaired by hand.
      console.error(`[polyth] matters file is damaged: ${file}`, error);
      throw fail("unavailable", "matters cannot be read");
    }
  };

  const write = (matters: readonly StandingMatter[]): void => {
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteSync(file, `${JSON.stringify({ version: 1, matters })}\n`, 0o600);
    known = null;
  };

  const change = (id: string, next: (matter: StandingMatter) => StandingMatter): StandingMatter => {
    let changed: StandingMatter | undefined;
    const matters = read().map((matter) => (matter.id === id ? (changed = next(matter)) : matter));
    if (!changed) throw notFound();
    write(matters);
    return changed;
  };

  return {
    results,
    list: read,
    bySession: (sessionId) => read().find((matter) => matter.sessionId === sessionId) ?? null,
    add({ sessionId, title, at, asked, from, begun }) {
      const matter: StandingMatter = {
        id: newId(), sessionId, title: plainLine(title, TITLE) || matterTitle(asked ?? ""), at, spokeAt: at,
        ...(asked ? { asked: plainLine(asked, MATTER_LINE) } : {}),
        ...(from ? { from: from.slice(0, FROM_MAX) } : {}),
        ...(begun ? { begun } : {}),
      };
      const kept = [...read(), matter];
      // Only what was put away long ago ever leaves.
      const over = kept.length - MATTERS_MAX;
      const gone = new Set(over > 0 ? kept.filter((one) => one.closedAt).sort((a, b) => a.closedAt! - b.closedAt!).slice(0, over) : []);
      write(kept.filter((one) => !gone.has(one)));
      for (const { id } of gone) results.drop(id);
      return matter;
    },
    say(sessionId, { line, said, until, turn }) {
      const own = read().find((matter) => matter.sessionId === sessionId);
      if (!own) throw notFound();
      return change(own.id, ({ said: _said, until: _until, saidTurn: _turn, rest: _rest, ...matter }) => ({
        ...matter,
        line: plainLine(line, MATTER_LINE),
        ...(said ? { said } : {}),
        ...((said === "waiting" || said === "planned") && until !== undefined ? { until } : {}),
        ...(turn !== undefined ? { saidTurn: turn } : {}),
      }));
    },
    close: (id, at) => change(id, (matter) => ({ ...matter, closedAt: at })),
    reopen: (id) => change(id, ({ closedAt: _closed, rest: _rest, ...matter }) => matter),
    moved(changes) {
      if (!changes.length) return;
      const by = new Map(changes.map((one) => [one.id, one]));
      write(read().map(({ move, rest, ...matter }) => {
        const one = by.get(matter.id);
        if (!one) return { ...matter, ...(move ? { move } : {}), ...(rest ? { rest } : {}) };
        return { ...matter, ...(one.spokeAt !== undefined ? { spokeAt: one.spokeAt } : {}), ...(one.move ? { move: one.move } : {}), ...(one.rest ? { rest: true } : {}) };
      }));
    },
    told(changes) {
      if (!changes.length) return;
      const by = new Map(changes.map((one) => [one.id, one]));
      write(read().map((matter) => {
        const one = by.get(matter.id);
        if (!one) return matter;
        return { ...matter, told: one.told, ...(one.sound !== undefined ? { sounds: [...(matter.sounds ?? []), one.sound].slice(-SOUNDS_KEPT) } : {}) };
      }));
    },
    later(notice, clock) {
      let found = false;
      const matters = read().map((matter) => {
        const { told } = matter;
        if (!told || !matter.sounds?.includes(notice) || (told.first !== notice && told.last !== notice)) return matter;
        found = true;
        const { first, last, ...rest } = told;
        return {
          ...matter,
          told: { ...rest, ...(first !== undefined && first !== notice ? { first } : {}), ...(last !== undefined && last !== notice ? { last } : {}), later: laterAt(clock) },
          sounds: matter.sounds.filter((at) => at !== notice),
        };
      });
      if (found) write(matters);
      return found;
    },
    looked(ids, at) {
      if (ids.length) write(read().map((matter) => (ids.includes(matter.id) ? { ...matter, lookedAt: at } : matter)));
    },
    mute: (id, muted, at) => change(id, ({ muted: _muted, ...matter }) => (muted
      ? { ...matter, muted: true }
      // From now on as if just told: what is left is the last one.
      : { ...matter, ...(matter.told ? { told: { move: matter.told.move, first: at } } : {}) })),
    drop(id) {
      write(read().filter((matter) => matter.id !== id));
      results.drop(id);
    },
    inTurn(work) {
      const result = (queues.get(file) ?? Promise.resolve()).then(work);
      const settled = result.then(() => undefined, () => undefined);
      queues.set(file, settled);
      void settled.then(() => { if (queues.get(file) === settled) queues.delete(file); });
      return result;
    },
  };
}

export type MatterSessions = Pick<SessionService, "snapshot"> & Partial<Pick<SessionService, "said">>;
/** A record beside the chat it belongs to, as this reader may see it. */
export interface OpenMatter { matter: StandingMatter; session: SessionProjection }

/** What it said about an earlier turn is not said about this one. */
function current(matter: StandingMatter, session: SessionProjection): StandingMatter {
  if (matter.saidTurn === undefined || matter.saidTurn === session.lastTurnAt) return matter;
  const { line: _line, said: _said, until: _until, ...rest } = matter;
  return rest;
}

const LAST_WORDS = 20;
/** Of those that rest, this many of the last are asked every time, and as many
 *  others in turn: one that woke by itself is found without asking them all. */
const RESTING_ASKED = 40;
const turns = new WeakMap<MatterStore, number>();

/** Which of them a read is for: some by id, those that stand on some days,
 *  every one of them; else what is under way and the last that are over. */
export type MatterWant = { ids: ReadonlySet<string> } | { from: number; to: number } | "all";

/** `checked` gets those that ended long ago and are asked only whether they still rest. */
function wanted(matters: MatterStore, want: MatterWant | undefined, checked: Set<string>): readonly StandingMatter[] {
  const all = matters.list();
  if (want === "all") return all;
  if (want && "ids" in want) return all.filter(({ id }) => want.ids.has(id));
  // One under way may come to stand on these days with this very read.
  if (want) return all.filter(({ at, spokeAt, rest }) => !rest || (at >= want.from && at < want.to) || (spokeAt >= want.from && spokeAt < want.to));
  const resting = all.filter(({ rest }) => rest).sort((a, b) => (b.closedAt ?? b.spokeAt) - (a.closedAt ?? a.spokeAt));
  const older = resting.slice(RESTING_ASKED);
  const begin = older.length ? (turns.get(matters) ?? 0) % older.length : 0;
  turns.set(matters, begin + RESTING_ASKED);
  const inTurn = older.slice(begin, begin + RESTING_ASKED);
  for (const { id } of inTurn) checked.add(id);
  const asked = new Set([...resting.slice(0, RESTING_ASKED), ...inTurn]);
  return all.filter((matter) => !matter.rest || asked.has(matter));
}

/** The records whose chats this reader may open, each chat asked anew; the
 *  others are not there at all. What became the person's move since the last
 *  read is written down, so its line stands where it came back. */
export async function readMatters(matters: MatterStore, sessions: MatterSessions, now: number, want?: MatterWant): Promise<OpenMatter[]> {
  const checked = new Set<string>();
  const found = await Promise.all(wanted(matters, want, checked).map(async (matter): Promise<OpenMatter | null> => {
    const session = await sessions.snapshot(matter.sessionId).catch(() => null);
    return session?.id === matter.sessionId ? { matter: current(matter, session), session } : null;
  }));
  const changes: Array<{ id: string; move?: string; spokeAt?: number; rest?: boolean }> = [];
  const open = await Promise.all(found.filter((one) => one !== null).map(async ({ matter, session }): Promise<OpenMatter> => {
    const { turn, state, at } = turnOf(matter, session, { now });
    const move = turn === "you" ? `${state}:${session.lastTurnAt ?? 0}` : undefined;
    let shown = matter;
    const rest = turn === "over";
    if (move !== matter.move || rest !== !!matter.rest) {
      const spokeAt = move && move !== matter.move ? Math.max(matter.at, Math.min(now, state === "late" || state === "after" ? at! : session.updatedAt ?? now)) : undefined;
      changes.push({ id: matter.id, ...(move ? { move } : {}), ...(spokeAt !== undefined ? { spokeAt } : {}), ...(rest ? { rest } : {}) });
      if (spokeAt !== undefined) shown = { ...matter, spokeAt };
    }
    if (state !== "result" || shown.line || !sessions.said) return { matter: shown, session };
    // It ended without a word about itself: its last words begin with it.
    const page = await sessions.said({ sessionIds: [matter.sessionId], limit: LAST_WORDS }).catch(() => null);
    const last = page?.messages.findLast((message) => message.role === "assistant" && !message.aside && message.text.trim());
    return { matter: last ? { ...shown, line: firstSentence(last.text) } : shown, session };
  }));
  matters.moved(changes);
  return checked.size ? open.filter(({ matter, session }) => !checked.has(matter.id) || turnOf(matter, session, { now }).turn !== "over") : open;
}

/** What an owner knows of a matter that waits, beside its record and its chat. */
export interface RemindFacts {
  /** The person has read what waits. */
  seen?: boolean;
  /** Tells one question of a turn from the next, with the moment it came. */
  asked?: { id: string | number; at: number };
  /** A permission that runs out. */
  deadline?: number;
}
export interface RemindInput extends RemindClock {
  matters: MatterStore;
  sessions: Pick<SessionService, "snapshot">;
  facts?(open: OpenMatter, state: RemindState): RemindFacts | Promise<RemindFacts>;
  /** Chats that may have woken since they came to rest. */
  woken?: ReadonlySet<string>;
  /** When the counterpart was heard over anything but its matters: it counts for the day. */
  heard?: readonly number[];
}

/** Of those that rest, this many are asked at each look, in turn. */
const RESTING_LOOKED = 5;
/** A turn that ended a moment ago may be followed by the next one at once. */
const SETTLES = 5_000;
/** "How did it go?" is not asked at the door. */
const AFTER_MS = 60 * 60_000;
const looks = new WeakMap<MatterStore, number>();

/** One look at a conversation's matters: what is to be said now is already
 *  written down as told when this returns. The caller only sends it. */
export async function takeReminder({ matters, sessions, facts, woken, heard = [], ...clock }: RemindInput): Promise<{ notice: RemindNotice | null; next: number | null }> {
  const all = matters.list();
  const resting = all.filter(({ rest }) => rest);
  const begin = resting.length ? (looks.get(matters) ?? 0) % resting.length : 0;
  looks.set(matters, begin + RESTING_LOOKED);
  const ids = new Set([
    ...all.filter(({ rest, sessionId }) => !rest || woken?.has(sessionId)), ...resting.slice(begin, begin + RESTING_LOOKED),
  ].map(({ id }) => id));
  if (!ids.size) return { notice: null, next: null };

  const seen: string[] = [];
  const asked = await Promise.all((await readMatters(matters, { snapshot: (id) => sessions.snapshot(id) }, clock.now, { ids })).map(async (open): Promise<RemindMatter | null> => {
    const { matter, session } = open;
    const move = turnOf(matter, session, clock);
    // Its moment has come: the time to ask is known from now on.
    const state = move.state === "planned" && move.at! <= clock.now ? "after" : move.state;
    const since = clock.now - (session.updatedAt ?? 0);
    if (!remindsOf(state) || ((state === "result" || state === "failed") && since >= 0 && since < SETTLES)) return null;
    // Its moment has passed; how long it takes is known when it brought a visit.
    if (state === "after") {
      const { minutes } = matters.results.list(matter.id).findLast(({ kind }) => kind === "visit")?.value ?? {};
      const asks = matter.until! + (typeof minutes === "number" ? minutes * 60_000 : 0) + AFTER_MS;
      return { id: matter.id, title: matter.title, state, move: `after:${session.lastTurnAt ?? 0}`, since: matter.spokeAt, from: asks };
    }
    const known = await facts?.(open, state) ?? {};
    if (known.seen) seen.push(matter.id);
    const deadline = known.deadline ?? (state !== "late" ? matter.until : undefined);
    return {
      id: matter.id, title: matter.title, state,
      move: `${state}:${session.lastTurnAt ?? 0}${known.asked ? `:${known.asked.id}` : ""}`,
      since: known.asked?.at ?? matter.spokeAt,
      ...(deadline !== undefined ? { deadline } : {}),
    };
  }));
  // From here to the end nothing waits: another look or a press cannot come between.
  const records = new Map(matters.list().map((matter) => [matter.id, matter]));
  const fresh = seen.filter((id) => { const one = asked.find((matter) => matter?.id === id); return one && (records.get(id)?.lookedAt ?? -1) < one.since; });
  matters.looked(fresh, clock.now);
  const waiting = asked.flatMap((one): RemindMatter[] => {
    const record = one && records.get(one.id);
    if (!record || seen.includes(one.id)) return [];
    const { told, muted, lookedAt } = record;
    return [{ ...one, ...(told ? { told } : {}), ...(muted ? { muted } : {}), ...(lookedAt !== undefined ? { lookedAt } : {}) }];
  });
  const plan = planReminder(waiting, [...heard, ...[...records.values()].flatMap(({ sounds }) => sounds ?? [])], clock);
  matters.told(plan.told);
  return { notice: plan.notice, next: plan.next };
}

/** What leaves the server. */
export const matterDto = ({ move: _move, saidTurn: _turn, begun: _begun, rest: _rest, told: _told, sounds: _sounds, lookedAt: _looked, ...matter }: StandingMatter): StandingMatterDto => matter;

const wordsOf = ({ title, asked, line }: StandingMatter): string =>
  // Each as a sentence of its own, so that what is found reads well.
  [title, asked, line].filter(Boolean).map((part) => (/[.!?…]$/u.test(part!) ? part : `${part}.`)).join(" ");

/** What the current version of its result says; a damaged file says nothing. */
function resultsWords({ results, kinds }: StandingMatters, id: string): string {
  try {
    const newest = results.list(id).at(-1);
    return newest ? `${newest.sentence} ${resultWords(newest.kind, newest.value, kinds)}` : "";
  } catch { return ""; }
}

/** The matters as entries: the living line, and a trace where it stood on an earlier day. */
export function matterRecords(open: readonly OpenMatter[], timeZone: string, use?: "count" | "search", more?: (id: string) => string): StandingRecord[] {
  return open.flatMap(({ matter }): StandingRecord[] => {
    const { id, at, spokeAt } = matter;
    const living: StandingRecord = {
      id: `matter:${id}`, kind: "matter", at: spokeAt, data: { matter: id }, words: [wordsOf(matter), more?.(id)].filter(Boolean).join(" "),
      // The gist of a day that held nothing else.
      ...(use ? { text: matter.title } : {}),
    };
    if (use === "search" || dayOf(at, timeZone) === dayOf(spokeAt, timeZone)) return [living];
    return [living, { id: `matter:${id}:trace`, kind: "matter", at, data: { matter: id, trace: true } }];
  });
}

/** The owner's book with its matters among its entries. A damaged file of
 *  matters takes none of the conversation with it. */
export async function withMatters(book: StandingBook, sessions: MatterSessions, now: number): Promise<StandingBook> {
  const { matters } = book;
  if (!matters) return book;
  // The first one the reader may open says how far back the months go.
  let began: number | undefined;
  try {
    for (const { sessionId, at } of [...matters.list()].sort((x, y) => x.at - y.at)) {
      if ((await sessions.snapshot(sessionId).catch(() => null))?.id === sessionId) { began = at; break; }
    }
  } catch { return book; }
  if (began === undefined) return book;
  // Only the ones that stand on the days that are read are asked for.
  const met = new Map<string, OpenMatter>();
  return {
    ...book,
    recordsSince: typeof book.recordsSince === "number" ? Math.min(book.recordsSince, began) : began,
    records: async (range) => {
      const open = await readMatters(matters, sessions, now, range.use === "search" ? "all" : { from: range.from, to: range.to }).catch(() => []);
      for (const one of open) met.set(one.matter.id, one);
      return [
        ...await book.records?.(range) ?? [],
        ...matterRecords(open, book.timeZone, range.use, range.use === "search" ? (id) => resultsWords(matters, id) : undefined)
          .filter(({ at }) => at >= range.from && at < range.to),
      ];
    },
    facts(range) {
      const own = book.facts?.(range) ?? {};
      const days = { ...own.days };
      const open = [...met.values()];
      const told = new Map<string, string>();
      for (const { matter, session } of open) {
        const { turn } = turnOf(matter, session, { now });
        const day = dayOf(matter.spokeAt, book.timeZone);
        // What came of one outranks that another is under way.
        if (turn === "over" && matter.line) told.set(day, `${matter.title}: ${matter.line}`);
        else if (!told.has(day)) told.set(day, matter.title);
      }
      // A day that holds only where one branched off is told by its name.
      for (const { matter } of open) {
        const day = dayOf(matter.at, book.timeZone);
        if (!told.has(day)) told.set(day, matter.title);
      }
      for (const day of range.days) if (told.has(day) && !days[day]?.gist) days[day] = { ...days[day], gist: told.get(day)! };
      return { ...own, days };
    },
  };
}

