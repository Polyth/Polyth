// What stands in today beside what was said: the next practice as one offer
// and the rest of the day under it. Pure, so that the promise "nothing stands
// twice" can be tested without a page.
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { CoachAboutFactDto } from "../aboutApi.ts";
import { allowsEasier } from "../../src/holds.ts";
import { coachMinuteOfDay } from "../coachTime.ts";
import type { DayFeed, FeedRow } from "../dayFeed.ts";
import { runnable, type RunState } from "../runModel.ts";

export const OFFER_ID = "today:offer";
export const AGENDA_ID = "today:agenda";
/** A line of the day as a place to bring the reader to. */
export const rowTarget = (id: string): string => `row:${id}`;

/** Something to do step by step: only this can be an offer. */
export const isPractice = (row: FeedRow): boolean =>
  row.kind === "routine" || (row.kind === "task" && (!!row.easy || !!row.steps?.length));

export const canRun = (row: FeedRow): boolean => row.kind !== "event" && runnable(row);

export type OfferState = "waiting" | "halfway" | "declined" | "held";
export interface DayOffer { row: FeedRow; state: OfferState }

/** What the person did on this page and still sees in its place. */
export interface DayHere {
  /** Items ticked here: they stay in the day, dimmed, and have no record beside it. */
  ticked: ReadonlySet<string>;
  /** The item whose offer was declined here. */
  declined: string | null;
}

export const easierIsRight = (row: FeedRow): boolean => !!row.easy && allowsEasier(row.health);
/** Whether it may be started now, from wherever it is asked for. */
export const mayStart = (row: FeedRow, mode: "full" | "easy"): boolean => !row.health || (mode === "easy" && easierIsRight(row));

/** The one practice to think of now. */
export function offerOf(feed: DayFeed, saved: Pick<RunState, "itemId"> | null, here: DayHere): DayOffer | null {
  const practices = [...feed.earlier, ...feed.timed, ...feed.anytime]
    .filter((row) => isPractice(row) && !row.done && !here.ticked.has(row.id));
  const halfway = saved && practices.find((row) => row.id === saved.itemId);
  if (halfway) return { row: halfway, state: halfway.health ? "held" : "halfway" };
  // What was just answered keeps its place; the next one waits in the day below.
  const answered = feed.declined.find((row) => row.id === here.declined);
  if (answered) return { row: answered, state: "declined" };
  // One held for health gives way to the next, unless its easier version is all right.
  const next = practices.find((row) => !row.health || easierIsRight(row)) ?? practices[0];
  if (next) return { row: next, state: next.health ? "held" : "waiting" };
  const last = feed.declined.at(-1);
  return last ? { row: last, state: "declined" } : null;
}

export type DayPartId = "now" | "later";
/** Which name the part has: up to noon, up to the evening, the evening, or both later ones. */
export type DayPartName = "now.noon" | "now.evening" | "now.night" | "afternoonOn" | "night";
export interface DayPart { id: DayPartId; name: DayPartName; rows: FeedRow[]; evening: boolean }

const NOON = 13 * 60;
const EVENING = 18 * 60;
const hourOf = (minute: number): 0 | 1 | 2 => (minute < NOON ? 0 : minute < EVENING ? 1 : 2);

/** The day without its offer and without what already has a record in the stream. */
export function agendaOf(input: {
  feed: DayFeed; offer: DayOffer | null; recorded: ReadonlySet<string>; here: DayHere; now: number; timeZone: string;
}): DayPart[] {
  const { feed, offer, recorded, here, now, timeZone } = input;
  const seen = new Set<string>();
  const stands = (row: FeedRow): boolean => {
    if (row.key === offer?.row.key || seen.has(row.key)) return false;
    if (row.done && recorded.has(row.id) && !here.ticked.has(row.id)) return false;
    seen.add(row.key);
    return true;
  };
  const current = hourOf(coachMinuteOfDay(now, timeZone));
  const timeOf = (row: FeedRow): number => (row.startMs === undefined ? current : Math.max(current, hourOf(coachMinuteOfDay(row.startMs, timeZone))));
  const timed = [...feed.timed, ...feed.done.filter((row) => row.startMs !== undefined), ...feed.declined.filter((row) => row.startMs !== undefined)]
    .sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
  const untimed = [...feed.anytime, ...feed.done.filter((row) => row.startMs === undefined), ...feed.declined.filter((row) => row.startMs === undefined)];
  const rows = [...feed.earlier, ...timed, ...untimed].filter(stands);
  const near = rows.filter((row) => timeOf(row) === current);
  const far = rows.filter((row) => timeOf(row) !== current);
  const parts: DayPart[] = [];
  // The evening has a question of its own, whatever is left to do.
  if (near.length || current === 2) {
    parts.push({ id: "now", name: current === 0 ? "now.noon" : current === 1 ? "now.evening" : "now.night", rows: near, evening: current === 2 });
  }
  if (far.length) {
    const afternoon = current === 0 && far.some((row) => timeOf(row) === 1);
    parts.push({ id: "later", name: afternoon ? "afternoonOn" : "night", rows: far, evening: true });
  }
  return parts;
}

/** Whether today holds anything of its own; an empty day shows neither offer nor list. */
export const dayHolds = (feed: DayFeed): boolean =>
  feed.earlier.length + feed.timed.length + feed.anytime.length + feed.done.length + feed.declined.length > 0;

const field = (entry: StandingEntryDto, name: string): unknown => entry.data?.[name];
export const itemOf = (entry: StandingEntryDto): string => {
  const id = field(entry, "itemId");
  return typeof id === "string" ? id : "";
};

/** Items that have a record of their own in these entries. */
export const recordedItems = (entries: readonly StandingEntryDto[]): ReadonlySet<string> =>
  new Set(entries.filter((entry) => entry.kind === "task" || entry.kind === "practice").map(itemOf).filter(Boolean));

/** Where an item stands today: as the offer, in the list, or as the record of what was done. */
export function placeOfItem(id: string, day: { offer: DayOffer | null; parts: readonly DayPart[] }, said: readonly StandingEntryDto[]): string | undefined {
  if (day.offer?.row.id === id) return OFFER_ID;
  if (day.parts.some(({ rows }) => rows.some((row) => row.kind !== "event" && row.id === id))) return rowTarget(id);
  return said.findLast((entry) => (entry.kind === "task" || entry.kind === "practice") && itemOf(entry) === id)?.id;
}

/** After the greeting; without one after the words the day began with, or first. */
function placeOf(entries: readonly StandingEntryDto[]): number {
  const greeting = entries.findIndex((entry) => entry.kind === "moment" && field(entry, "moment") === "morning");
  const spoken = entries.findIndex((entry) => entry.kind === "you");
  if (greeting >= 0 && (spoken < 0 || greeting < spoken)) return greeting + 1;
  let first = 0;
  while (entries[first]?.kind === "them") first += 1;
  return first;
}

/** Today's entries with the offer and the day put in, and without what those already show. */
export function arrangeToday(entries: readonly StandingEntryDto[], day: {
  offer: boolean; agenda: boolean; ticked: ReadonlySet<string>; start: number;
}): readonly StandingEntryDto[] {
  const practised = new Set(entries.filter((entry) => entry.kind === "practice").map(itemOf));
  const said = entries.filter((entry) => entry.kind !== "task" || !(day.ticked.has(itemOf(entry)) || practised.has(itemOf(entry))));
  const own: StandingEntryDto[] = [];
  // "How is it now?" on the day to look again comes before anything the day offers, the greeting included.
  const asked = said.findIndex((entry) => entry.kind === "them" && field(entry, "review") === true);
  const greeting = said.findIndex((entry) => entry.kind === "moment" && field(entry, "moment") === "morning");
  let place = Math.max(placeOf(said), asked + 1);
  if (asked > greeting && greeting >= 0 && !said.slice(greeting, asked).some((entry) => entry.kind === "you")) {
    said.splice(greeting, 0, ...said.splice(asked, 1));
    place = Math.max(placeOf(said), greeting + 2);
  }
  const at = said[place - 1]?.at ?? said[0]?.at ?? day.start;
  if (day.offer) own.push({ id: OFFER_ID, kind: "offer", at });
  if (day.agenda) own.push({ id: AGENDA_ID, kind: "agenda", at });
  return own.length ? [...said.slice(0, place), ...own, ...said.slice(place)] : asked < 0 && said.length === entries.length ? entries : said;
}

/** A fact that was taken back, or not to be kept, where it was said. */
export type FactFate = "forgotten" | "declined";
export interface KeptFacts {
  /** Entries as they were, by their id: their place outlives the fact. */
  entries: ReadonlyMap<string, StandingEntryDto>;
  fates: ReadonlyMap<string, FactFate>;
  /** Forgotten facts as they were, whole: what brings each back as itself. */
  were: ReadonlyMap<string, CoachAboutFactDto>;
}

export interface FactShown { id: string; topic: string; text: string; avoid?: string; since?: string; state?: string }
export const factsOf = (entry: StandingEntryDto): FactShown[] => {
  const facts = field(entry, "facts");
  return Array.isArray(facts) ? facts as unknown as FactShown[] : [];
};

/** The server tells a forgotten fact anew at the hour it was forgotten; here it stays where it was. */
export function keepFacts(entries: readonly StandingEntryDto[], kept: Pick<KeptFacts, "entries" | "fates">): readonly StandingEntryDto[] {
  if (!kept.entries.size && !kept.fates.size) return entries;
  const covered = new Set(kept.fates.keys());
  for (const entry of kept.entries.values()) for (const fact of factsOf(entry)) covered.add(fact.id);
  const rest = entries.filter((entry) => {
    if (entry.kind !== "fact") return true;
    const facts = factsOf(entry);
    return facts.length ? !facts.every((fact) => covered.has(fact.id)) : !covered.has(entry.id.slice("fact:".length));
  });
  return [...rest, ...kept.entries.values()].sort((a, b) => a.at - b.at);
}
