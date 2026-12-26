// When a matter that waits for the person speaks again, and when it keeps
// silent. Pure: the owner gives the matters, the clock and the quiet hours,
// writes down what is told and only then sends it.
import { plainLine } from "@polyth/session/search-text";
import { dayOf, shiftDay, startOfDay } from "./days.ts";
import { en, type StandingChatMessageKey } from "./i18n/en.ts";
import { uk } from "./i18n/uk.ts";
import type { MatterState } from "./turn.ts";

/** Minutes of the local day; `from` after `to` goes over midnight. */
export interface QuietHours { from: number; to: number }

/** What the person was told about the state a matter is in now. */
export interface MatterTold {
  /** The state it is about: another one starts anew. */
  move: string;
  first?: number;
  /** The second one; there is no third. */
  last?: number;
  /** They asked for it later. */
  later?: number;
}

export interface RemindMatter {
  id: string;
  title: string;
  state: MatterState;
  /** Differs for every new question, version or failure. */
  move: string;
  /** When it became the person's. */
  since: number;
  told?: MatterTold;
  muted?: boolean;
  /** When they last opened it. */
  lookedAt?: number;
  /** After this there is nothing left to decide. */
  deadline?: number;
  /** Not to be told before this moment. */
  from?: number;
}

export interface RemindClock { now: number; timeZone: string; quiet: QuietHours | null }

/** What waits for the person in the chat itself, or for an answer from outside. */
export type RemindState = "question" | "permission" | "result" | "failed" | "late";
/** `after`: an agreed moment has passed. Its owner has nothing to add to that. */
export type RemindedState = RemindState | "after";
export interface RemindLine { id: string; title: string; state: RemindedState; last: boolean }
/** One notification. `at` names it: every matter in it was told at that moment. */
export interface RemindNotice { at: number; lines: RemindLine[] }
export interface RemindPlan {
  notice: RemindNotice | null;
  /** To be kept before the notice goes out. */
  told: Array<{ id: string; told: MatterTold; sound?: number }>;
  /** When to look again if nothing changes before; null for never. */
  next: number | null;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LATER = 3 * HOUR;
const BEFORE_DEADLINE = 2 * HOUR;
/** A deadline this soon after the first reminder needs no second one. */
const APART = HOUR;
const SOUNDS_A_DAY = 2;
const NAMED = 4;
const REMINDS: ReadonlySet<MatterState> = new Set<RemindedState>(["question", "permission", "result", "failed", "late", "after"]);

export const remindsOf = (state: MatterState): state is RemindedState => REMINDS.has(state);

const clocks = new Map<string, Intl.DateTimeFormat>();
function minuteOf(at: number, timeZone: string): number {
  let clock = clocks.get(timeZone);
  if (!clock) {
    clock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    if (clocks.size > 64) clocks.clear();
    clocks.set(timeZone, clock);
  }
  const [hour, minute] = clock.format(at).split(":").map(Number);
  return hour! * 60 + minute!;
}

/** A time of day on a civil day, also where the clock changes in between. */
function momentOf(day: string, minute: number, timeZone: string): number {
  const guess = startOfDay(day, timeZone) + minute * MINUTE;
  const off = minute - minuteOf(guess, timeZone);
  // The nearer way round: a guess may have slipped over midnight.
  return guess + (off > 720 ? off - 1_440 : off < -720 ? off + 1_440 : off) * MINUTE;
}

function isQuiet(at: number, { timeZone, quiet }: Omit<RemindClock, "now">): boolean {
  if (!quiet || quiet.from === quiet.to) return false;
  const minute = minuteOf(at, timeZone);
  return quiet.from < quiet.to ? minute >= quiet.from && minute < quiet.to : minute >= quiet.from || minute < quiet.to;
}

/** The next time the quiet hours end, or without any the next day begins. */
function endOfQuiet(at: number, { timeZone, quiet }: Omit<RemindClock, "now">): number {
  const day = dayOf(at, timeZone);
  const end = quiet?.to ?? 0;
  const today = momentOf(day, end, timeZone);
  return today > at ? today : momentOf(shiftDay(day, 1), end, timeZone);
}

/** The morning of a later day. */
function morningAfter(at: number, clock: Omit<RemindClock, "now">): number {
  return momentOf(shiftDay(dayOf(at, clock.timeZone), 1), clock.quiet?.to ?? 0, clock.timeZone);
}

const awake = (at: number, clock: Omit<RemindClock, "now">): number => (isQuiet(at, clock) ? endOfQuiet(at, clock) : at);

/** Two hours before it, or in the evening when that falls into the night. */
function beforeDeadline(deadline: number, clock: Omit<RemindClock, "now">): number {
  const at = deadline - BEFORE_DEADLINE;
  if (!clock.quiet || !isQuiet(at, clock)) return at;
  const day = dayOf(at, clock.timeZone);
  const start = momentOf(day, clock.quiet.from, clock.timeZone);
  return (start <= at ? start : momentOf(shiftDay(day, -1), clock.quiet.from, clock.timeZone)) - HOUR;
}

/** «Пізніше», pressed now. */
export const laterAt = (clock: RemindClock): number => awake(clock.now + LATER, clock);

function dueAt({ since, from, deadline }: RemindMatter, { first, later }: MatterTold, clock: RemindClock): number {
  if (later !== undefined) return later;
  if (first === undefined) return Math.max(from ?? 0, Math.min(since, clock.now));
  const moments = [first + DAY, ...(clock.quiet ? [morningAfter(first, clock)] : [])];
  if (deadline !== undefined && deadline > clock.now) {
    const before = beforeDeadline(deadline, clock);
    if (before - first >= APART) moments.push(before);
  }
  return awake(Math.min(...moments), clock);
}

/** What a counterpart keeps of its morning notice. */
export interface MorningTold {
  /** The last day whose morning was looked at, whether or not there was anything to say. */
  day: string;
  /** When its notice was heard; that names it. */
  at?: number;
  /** It told of more than matters. */
  others?: boolean;
  /** They asked for it later. */
  later?: number;
}

/** A server that was down at the hour still says good morning this long. */
const MORNING_LASTS = 3 * HOUR;

/** Whether the notice of the day is to be put together now: once, as the quiet
 *  hours end, and again when the person asked for it later. */
export function morningDue(told: MorningTold | undefined, clock: RemindClock): boolean {
  const { now, timeZone, quiet } = clock;
  if (isQuiet(now, clock)) return false;
  if (told?.later !== undefined) return told.later <= now;
  const today = dayOf(now, timeZone);
  if (told?.day === today) return false;
  const begins = momentOf(today, quiet?.to ?? 0, timeZone);
  return now >= begins && now < begins + MORNING_LASTS;
}

/** `sounds`: when this counterpart was heard before, over whatever matter. */
export function planReminder(matters: readonly RemindMatter[], sounds: readonly number[], clock: RemindClock): RemindPlan {
  const { now, timeZone } = clock;
  const today = dayOf(now, timeZone);
  const heard = new Set(sounds);
  const changes = new Map<string, RemindPlan["told"][number]>();
  const open: Array<{ matter: RemindMatter; told: MatterTold }> = [];

  for (const matter of matters) {
    const { id, move, muted, since, lookedAt } = matter;
    if (!remindsOf(matter.state)) continue;
    const told: MatterTold = matter.told?.move === move ? matter.told : { move };
    if (lookedAt !== undefined && lookedAt >= since) continue;
    if (muted) {
      // Kept as told, so that taking the silence back does not ring at once.
      if (told.first === undefined) changes.set(id, { id, told: { move, first: now } });
      continue;
    }
    if (told.last === undefined) open.push({ matter, told });
  }

  const due = isQuiet(now, clock) ? [] : open.filter(({ matter, told }) => dueAt(matter, told, clock) <= now);
  const endsToday = ({ deadline }: RemindMatter): boolean => deadline !== undefined && deadline > now && dayOf(deadline, timeZone) === today;
  const free = [...heard].filter((at) => dayOf(at, timeZone) === today).length < SOUNDS_A_DAY
    || due.some(({ matter, told }) => told.later !== undefined || endsToday(matter));

  let notice: RemindNotice | null = null;
  if (due.length && free) {
    let at = now;
    while (heard.has(at)) at += 1;
    const lines = due.map(({ matter, told }) => ({ matter, last: told.first !== undefined }))
      .sort((a, b) => (a.matter.deadline ?? Infinity) - (b.matter.deadline ?? Infinity) || Number(b.last) - Number(a.last) || a.matter.since - b.matter.since || 0)
      .map(({ matter: { id, title, state }, last }): RemindLine => ({ id, title, state: state as RemindedState, last }));
    notice = { at, lines };
    for (const one of due) {
      const { later: _later, ...told } = one.told;
      one.told = told.first === undefined ? { ...told, first: at } : { ...told, last: at };
      changes.set(one.matter.id, { id: one.matter.id, told: one.told, sound: at });
    }
  }

  const held = due.length > 0 && !free;
  const next = open.filter(({ told }) => told.last === undefined)
    .map(({ matter, told }) => {
      const at = awake(Math.max(now, dueAt(matter, told, clock)), clock);
      return held && at <= now ? morningAfter(now, clock) : at;
    });
  return { notice, told: [...changes.values()], next: next.length ? Math.min(...next) : null };
}

// ---- its words ----

/** `locale` is the person's; uk and en are written, others read English. */
function sayIn(locale: string): (key: StandingChatMessageKey, values?: Record<string, string>) => string {
  const words: Readonly<Record<string, string>> = locale.toLowerCase().startsWith("uk") ? uk : en;
  return (key, values = {}) => words[key]!.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
}

const MORNING_NAMED = 3;
/** Three of these, the greeting and the end fit into one notice. */
const MORNING_ITEM = 48;

/** The day in one notice: up to three things, a few words each. */
export function morningWords(items: ReadonlyArray<{ title: string; last?: boolean }>, locale: string): { body: string; open: string; later: string } {
  const say = sayIn(locale);
  // What stands after a dash is why; the page tells it.
  const short = ({ title }: { title: string }): string => plainLine(title.split(/\s[—–]\s/)[0]!, MORNING_ITEM).replace(/[.;,]+$/u, "");
  const shown = items.slice(0, MORNING_NAMED).map(short);
  const more = items.length - shown.length;
  const said = say("standing.remind.morning", { titles: [...shown, ...(more ? [say("standing.remind.more", { count: String(more) })] : [])].join(" · ") });
  const last = items.filter((item) => item.last);
  const end = !last.length ? "" : last.length === items.length ? say("standing.remind.last") : say("standing.remind.lastOf", { titles: last.map(short).join(", ") });
  return { body: end ? `${said}${/[.!?…]$/u.test(said) ? "" : "."} ${end}` : said, open: say("standing.remind.open"), later: say("standing.remind.later") };
}

export function remindWords({ lines }: RemindNotice, locale: string): { body: string; open: string; later: string } {
  const say = sayIn(locale);
  const names = (some: readonly RemindLine[]): string => some.map(({ title }) => title).join(", ");
  const [one] = lines;
  const shown = lines.slice(0, NAMED);
  const more = lines.length - shown.length;
  const said = lines.length === 1
    ? say(`standing.remind.${one!.state}`, { title: one!.title })
    : say("standing.remind.many", { titles: names(shown) + (more ? `, ${say("standing.remind.more", { count: String(more) })}` : "") });
  const last = lines.filter((line) => line.last);
  const end = !last.length ? "" : last.length === lines.length ? say("standing.remind.last") : say("standing.remind.lastOf", { titles: names(last) });
  return { body: end ? `${said}. ${end}` : said, open: say("standing.remind.open"), later: say("standing.remind.later") };
}
