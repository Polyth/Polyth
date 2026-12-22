/**
 * It hurts, and a practice wanted back. The rule of this file: what is held is
 * let go only by a plain answer that it is better, and what waits for a doctor
 * only by the doctor's word. In doubt it stays held.
 */
import { EMERGENCY_NUMBER } from "../emergency.ts";
import { activeHoldFor, isPracticeTask } from "../holds.ts";
import { localInstant, localMinuteOfDay, shiftLocalDate, localDateAt } from "../home.ts";
import type { CoachLine, CoachPracticeHold, CoachStore } from "../index.ts";
import { momentOf } from "../moments.ts";
import { resolveCoachLocale } from "../outreachCopy.ts";
import { question, replies, saidToday, tell, todayOf, words, zoneOf, type LineAnswer, type LineContext } from "./core.ts";

const LOOK_AGAIN_DAYS = 3;
const itemsOf = (line: CoachLine): string[] => (Array.isArray(line.data.items) ? line.data.items as string[] : []);
const dayAhead = (ctx: LineContext, days: number): string => shiftLocalDate(todayOf(ctx), days, zoneOf(ctx.store)).key;

const waitsForDoctor = (store: CoachStore, itemId: string): boolean =>
  store.listPracticeHolds({ activeOnly: true }).some((hold) => hold.itemId === itemId && hold.doctor === true);

/** Everything done step by step, whatever its day: each practice, and tasks with steps or an easier version. An errand goes on as it was. */
function everything(ctx: LineContext, also: readonly string[]): string[] {
  const { store } = ctx;
  return [...new Set([
    ...store.listRoutines("active").map(({ id }) => id),
    ...store.listCommitments({ status: "open", limit: 500 }).filter(isPracticeTask).map(({ id }) => id),
    ...also,
  ])];
}

type HoldHow = "passed" | "mild" | "strong" | "urgent";
function hold(ctx: LineContext, itemIds: readonly string[], how: HoldHow): void {
  const inDays = how === "mild" ? LOOK_AGAIN_DAYS : how === "strong" ? 1 : undefined;
  ctx.store.holdPractices({
    itemIds, scope: how === "passed" ? "today" : "until_better", reason: words(ctx, `hold.${how}`), dateKey: todayOf(ctx).key,
    ...(inDays ? { reviewOn: dayAhead(ctx, inDays) } : {}), ...(how === "strong" ? { whole: true } : {}), ...(how === "urgent" ? { doctor: true } : {}),
  });
}

export function sayHurts(ctx: LineContext, input: { itemId: string; title: string; step?: string }): CoachLine {
  return question(ctx, "hurts", words(ctx, "hurts.q"), replies(ctx,
    ["passed", "hurts.passed"], ["mild", "hurts.mild"], ["strong", "hurts.strong"], ["urgent", "hurts.urgent"]),
  { data: { items: [input.itemId], about: input.step ? `${input.title}, ${input.step}` : input.title } });
}

export function answerHurts(ctx: LineContext, line: CoachLine, { reply }: LineAnswer): void {
  const items = itemsOf(line);
  const about = { about: line.data.about ?? "" };
  if (reply === "passed") { hold(ctx, items, "passed"); tell(ctx, "hurts-passed", words(ctx, "hurts.saidPassed"), about); }
  if (reply === "mild") { hold(ctx, items, "mild"); tell(ctx, "hurts-mild", words(ctx, "hurts.saidMild"), about); }
  if (reply === "strong") { hold(ctx, everything(ctx, items), "strong"); tell(ctx, "hurts-strong", words(ctx, "hurts.saidStrong"), about); }
  if (reply === "urgent") { hold(ctx, everything(ctx, items), "urgent"); tell(ctx, "hurts-urgent", words(ctx, "hurts.saidUrgent", { number: EMERGENCY_NUMBER }), about); }
}

/** The question was left without an answer: what hurt rests today all the same. */
export function restUnanswered(store: CoachStore, line: CoachLine, now: number): void {
  if (line.step === "hurts") hold({ store, locale: resolveCoachLocale(store.locale()), now }, itemsOf(line), "passed");
}

// ---- wanted back ----

const titleOf = (store: CoachStore, itemId: string): string | undefined => store.getRoutine(itemId)?.title ?? store.getCommitment(itemId)?.title;

/** The question before a practice goes on; the same one when the day to look again has come. */
function askHowNow(ctx: LineContext, itemIds: readonly string[], clientId?: string): CoachLine {
  const { store } = ctx;
  const data = { items: [...itemIds], about: itemIds.map((id) => titleOf(store, id)).filter(Boolean).slice(0, 3).join(", ") };
  if (itemIds.some((id) => waitsForDoctor(store, id))) {
    return question(ctx, "release-doctor", words(ctx, "doctor.q"), replies(ctx, ["yes", "doctor.yes"], ["no", "doctor.no"]), { data });
  }
  return question(ctx, "release", words(ctx, "release.q"), replies(ctx,
    ["fine", "release.fine"], ["still", "release.still"], ["worse", "release.worse"]), { data, ...(clientId ? { clientId } : {}) });
}

export function sayRelease(ctx: LineContext, itemId: string): CoachLine {
  if (!activeHoldFor(ctx.store.listPracticeHolds({ activeOnly: true }), itemId, todayOf(ctx).key)) {
    throw Object.assign(new Error("this practice is not held"), { code: "not-held" });
  }
  return askHowNow(ctx, [itemId]);
}

/** The same item is asked about already. */
export const asksAbout = (line: CoachLine, steps: readonly string[], itemId: string): boolean =>
  steps.includes(line.step) && itemsOf(line).includes(itemId);

export function answerRelease(ctx: LineContext, line: CoachLine, { reply }: LineAnswer): void {
  const { store } = ctx;
  const items = itemsOf(line);
  const letGo = (ids: readonly string[]): void => {
    for (const itemId of ids) store.releasePracticeHold({ itemId });
    tell(ctx, "released", words(ctx, "release.saidFine"));
  };
  if (line.step === "release-doctor") {
    if (reply === "yes") letGo(items);
    else tell(ctx, "still-held", words(ctx, "doctor.saidNo"));
    return;
  }
  if (reply === "fine") letGo(items.filter((id) => !waitsForDoctor(store, id)));
  if (reply === "still") {
    // Asked about again and answered: strong pain gives way to a milder hold.
    for (const itemId of items) if (!waitsForDoctor(store, itemId)) store.releasePracticeHold({ itemId });
    hold(ctx, items, "mild");
    const day = shiftLocalDate(todayOf(ctx), LOOK_AGAIN_DAYS, zoneOf(store));
    const date = new Intl.DateTimeFormat(ctx.locale, { day: "numeric", month: "long", timeZone: "UTC" }).format(Date.UTC(day.year, day.month - 1, day.day));
    tell(ctx, "still-held", words(ctx, "release.saidStill", { date }));
  }
  if (reply === "worse") {
    hold(ctx, everything(ctx, items), "strong");
    tell(ctx, "hurts-strong", words(ctx, "hurts.saidStrong"));
  }
}

// ---- the day to look again ----

export interface ReviewDue { key: string; dateKey: string; atMs: number; itemIds: string[] }

const isLive = (store: CoachStore, { itemId }: CoachPracticeHold): boolean =>
  store.getRoutine(itemId)?.status === "active" || store.getCommitment(itemId)?.status === "open";

/** The first moment from `from` on that is not before their morning hour and not in quiet hours. */
function awakeAt(store: CoachStore, from: number): number {
  const zone = zoneOf(store);
  const morning = momentOf(store, "morning").minuteOfDay;
  const quiet = store.reminderPrefs().quietHours;
  let at = from;
  for (let turn = 0; turn < 4; turn += 1) {
    const day = localDateAt(at, zone);
    const minute = localMinuteOfDay(at, zone);
    if (minute < morning) { at = localInstant(day, morning, zone); continue; }
    if (!quiet) return at;
    const { startMinute: start, endMinute: end } = quiet;
    if (!(start > end ? minute >= start || minute < end : minute >= start && minute < end)) return at;
    at = localInstant(start > end && minute >= start ? shiftLocalDate(day, 1, zone) : day, end, zone);
  }
  return at;
}

const isReview = (line: CoachLine): boolean => line.clientId?.startsWith("review:") ?? false;
const dueHolds = (store: CoachStore): CoachPracticeHold[] => store.listPracticeHolds({ activeOnly: true })
  .filter((one) => one.scope === "until_better" && one.reviewOn && !one.doctor && isLive(store, one));

/** The next hold to ask about, together with those made with it; never beside another question of that day.
 *  A milder one is asked about once, strong pain each morning until there is an answer. */
export function nextReview(store: CoachStore, nowMs: number): ReviewDue | undefined {
  const holds = dueHolds(store);
  if (!holds.length) return undefined;
  const zone = zoneOf(store);
  const today = localDateAt(nowMs, zone);
  const tomorrow = shiftLocalDate(today, 1, zone).key;
  const open = store.openLine();
  const first = open && saidToday({ store, now: nowMs }, open) ? tomorrow : today.key;
  const keyOn = (one: CoachPracticeHold, day: string): string => `review:${one.createdAt}:${one.whole ? day : one.reviewOn}`;
  let best: (ReviewDue & { whole: boolean }) | undefined;
  for (const one of holds) {
    let day = one.reviewOn! > first ? one.reviewOn! : first;
    if (store.lineByClientId(keyOn(one, day))) {
      if (!one.whole || day > today.key) continue;
      day = tomorrow;
    }
    const key = keyOn(one, day);
    if (best?.key === key) continue;
    const [year, month, date] = day.split("-").map(Number) as [number, number, number];
    const atMs = awakeAt(store, day > today.key ? localInstant({ year, month, day: date }, 0, zone) : nowMs);
    const whole = one.whole === true;
    if (!best || atMs < best.atMs || (atMs === best.atMs && (whole !== best.whole ? whole : key < best.key))) {
      best = { key, dateKey: day, atMs, whole, itemIds: holds.filter((other) => keyOn(other, day) === key).map(({ itemId }) => itemId) };
    }
  }
  if (!best) return undefined;
  const { whole: _, ...due } = best;
  return due;
}

/** Strong pain whose day to ask has come and that has no answer: no other question of the morning stands beside it. */
export const waitsForHowNow = (store: CoachStore, nowMs: number): boolean => {
  const today = localDateAt(nowMs, zoneOf(store)).key;
  return dueHolds(store).some((one) => one.whole && one.reviewOn! <= today);
};

/** "How is it now?" as it was asked today and still waits. */
export function openReview(store: CoachStore, nowMs: number): CoachLine | undefined {
  const open = store.openLine();
  return open && isReview(open) && saidToday({ store, now: nowMs }, open) ? open : undefined;
}

/** Say it now; false when it is no longer to be said. */
export function sayReview(store: CoachStore, nowMs: number): boolean {
  const due = nextReview(store, nowMs);
  if (!due || due.atMs > nowMs) return false;
  store.inOneStep(() => {
    // A question of an earlier day was left without an answer: it does not stand in the way for ever.
    const open = store.openLine();
    if (open && store.closeLine(open.id)) restUnanswered(store, open, nowMs);
    // The same question of an earlier day gives its place to this one.
    const before = store.lastLine(["release"]);
    if (before && before.data.answer === undefined) store.noteLine(before.id, { replaced: true });
    askHowNow({ store, locale: resolveCoachLocale(store.locale()), now: nowMs }, due.itemIds, due.key);
  });
  return true;
}
