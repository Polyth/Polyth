import type { CoachRoutine, CoachStore } from "./index.ts";
import { message } from "./outreachCopy.ts";
import { isCoachTimeZone, localDateAt, localInstant, routineDueOn, shiftLocalDate } from "./home.ts";
import { activeHoldFor } from "./holds.ts";

/** One practice notice that has not been delivered or recorded as missed yet. */
export interface PracticeNotice {
  routine: CoachRoutine;
  /** The local day of the practice, `YYYY-MM-DD`. */
  dateKey: string;
  /** When the notice is due: the practice start minus the lead, on the local wall clock. */
  atMs: number;
  /** The practice's own start; a notice is never sent after it. */
  startMs: number;
}

const TITLE_MAX = 120;

/**
 * The earliest practice notice still open. It looks at today and tomorrow of
 * the Coach time zone only; a routine counts when it is active, has a time,
 * falls due that day by its cadence, has no resolved occurrence and no
 * recorded notice, and existed before the notice was due. Quiet hours play no
 * part: the person chose the practice time, so the notice stays just before it.
 */
export function nextPracticeNotice(store: CoachStore, nowMs: number): PracticeNotice | undefined {
  const lead = store.reminderPrefs().practiceLeadMinutes;
  if (lead === null) return undefined;
  const zone = store.profile().timeZone;
  const timeZone = isCoachTimeZone(zone) ? zone : "UTC";
  const today = localDateAt(nowMs, timeZone);
  const holds = store.listPracticeHolds({ activeOnly: true });
  let best: PracticeNotice | undefined;
  for (const routine of store.listRoutines("active")) {
    const minute = routine.preferredMinuteOfDay;
    if (minute === undefined) continue;
    for (const date of [today, shiftLocalDate(today, 1, timeZone)]) {
      if (!routineDueOn(routine, date, timeZone)) continue;
      if (activeHoldFor(holds, routine.id, date.key)) continue;
      if (store.getRoutineOccurrence(routine.id, date.key)) continue;
      if (store.getPracticeNotice(routine.id, date.key)) continue;
      const startMs = localInstant(date, minute, timeZone);
      // Local wall clock, so a DST-transition day still reads 05:50; across midnight fall back to elapsed time.
      const atMs = minute - lead >= 0 ? localInstant(date, minute - lead, timeZone) : startMs - lead * 60_000;
      if (atMs < routine.createdAt) continue;
      if (!best || atMs < best.atMs) best = { routine, dateKey: date.key, atMs, startMs };
    }
  }
  return best;
}

const clock = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

/** `title` ≤ 120 characters; `body` `06:00 · 20′ · <first step>`, missing parts left out. */
export function practiceNoticeText(
  routine: CoachRoutine,
  opts: { locale?: string; notTwice?: boolean } = {},
): { title: string; body: string } {
  // The "not twice" line takes the place of the first step.
  const locale = opts.locale ?? "en";
  const lead = opts.notTwice
    ? routine.easy
      ? message(locale, "coach.notice.notTwice", { minutes: routine.easy.minutes })
      : message(locale, "coach.notice.notTwicePlain")
    : routine.steps?.[0]?.title;
  const parts = [
    routine.preferredMinuteOfDay !== undefined ? clock(routine.preferredMinuteOfDay) : undefined,
    routine.minutes !== undefined ? `${routine.minutes}′` : undefined,
    lead,
  ].filter((part): part is string => part !== undefined);
  return { title: routine.title.trim().slice(0, TITLE_MAX), body: parts.join(" · ") };
}
