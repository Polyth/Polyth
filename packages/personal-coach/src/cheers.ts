/**
 * The encouraging phrase as an entry of the conversation: made right after a
 * result, a completed task or a measure was recorded, kept as it was said.
 * Pure rules over the store; no model.
 */
import type { CoachCheer, CoachStore } from "./index.ts";
import { isAboutGuardTopic } from "./about.ts";
import { buildCoachHome, isCoachTimeZone, localDateAt, localDayWindow } from "./home.ts";
import { ringOf } from "./facts.ts";
import { phraseContextOf } from "./factsLoad.ts";
import { phraseCandidates, phraseText, type PhraseId } from "./phrases.ts";

const DAY = 86_400_000;
/** Only these conditions make a cheer. */
export const CHEER_PHRASES: readonly PhraseId[] = ["milestone", "record", "monthAgo", "comeback", "nth", "easyDone"];
/** At most this many cheers in seven days, and one a day. */
export const CHEER_MAX_IN_WEEK = 2;
export const CHEER_WEEK_MS = 7 * DAY;
/** The same phrase does not come back within thirty days. */
export const CHEER_PHRASE_REST_MS = 30 * DAY;

/**
 * Make at most one cheer for this moment, if every rule allows it. Never
 * throws: a failed cheer must not fail the result, task or measure that
 * triggered it.
 */
export function maybeCheer(store: CoachStore, now: number): CoachCheer | undefined {
  try {
    const profile = store.profile();
    const timeZone = isCoachTimeZone(profile.timeZone) ? profile.timeZone : "UTC";
    const today = localDateAt(now, timeZone);
    if (store.cheerForDay(today.key)) return undefined;
    const week = store.listCheers({ sinceMs: now - CHEER_WEEK_MS, limit: 10 })
      .filter((cheer) => cheer.createdAt > now - CHEER_WEEK_MS);
    if (week.length >= CHEER_MAX_IN_WEEK) return undefined;

    // Never on a day with a new pain, injury or illness fact.
    const window = localDayWindow(today, timeZone);
    const factsToday = store.listAboutBetween(window.start, window.end)
      .filter((fact) => fact.state !== "past" && isAboutGuardTopic(fact.topic));
    if (factsToday.length > 0) return undefined;

    const home = buildCoachHome(store, { now });
    const ctx = phraseContextOf(store, now, ringOf(home.today.count));
    let candidates = phraseCandidates(ctx).filter((candidate) => CHEER_PHRASES.includes(candidate.id));
    // The day after a miss gets only a comeback line, never another cheer.
    if (ctx.comeback) candidates = candidates.filter((candidate) => candidate.id === "comeback");
    if (candidates.length === 0) return undefined;

    for (const candidate of candidates) {
      const recent = store.listCheers({ sinceMs: now - CHEER_PHRASE_REST_MS, phraseId: candidate.id, limit: 1 })
        .filter((cheer) => cheer.createdAt > now - CHEER_PHRASE_REST_MS);
      if (recent.length > 0) continue;
      return store.createCheer({ dateKey: today.key, phraseId: candidate.id, text: phraseText(candidate, store.locale()), aboutDay: today.key });
    }
    return undefined;
  } catch {
    return undefined;
  }
}
