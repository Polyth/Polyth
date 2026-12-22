// What a matter says in one line. Its own words come first; ours only where it
// has said nothing, and never both.
import { getLocale, tr, type TranslationKey } from "../../../../apps/web/src/i18n/index.ts";
import { daysBetween, civilDate, dayOf } from "../../src/days.ts";
import type { StandingLabels } from "../../src/labels.ts";
import { asks } from "../../src/rhythm.ts";
import { together } from "../../src/together.ts";
import type { MatterItem } from "./groups.ts";

/** The same words to somebody the counterpart is on first-name terms with. */
type Personal<K> = K extends `${infer Key}.informal` ? Key : never;
export const trTo = (informal: boolean, key: Personal<TranslationKey>, values?: Record<string, string | number>): string =>
  tr((informal ? `${key}.informal` : key) as TranslationKey, values);

export interface MatterTime { labels: StandingLabels; timeZone: string; today: string }

/** The hour of today, the date of any other day. */
export const whenOf = (at: number, { labels, timeZone, today }: MatterTime): string => {
  const day = dayOf(at, timeZone);
  return day === today ? labels.time(at) : labels.date(day);
};

/** An agreed moment, said as one says it: "Сьогодні об 11:00", "У четвер о 9:30", "24 грудня о 10:00". */
export function agreedOf(at: number, { labels, timeZone, today }: MatterTime): string {
  const day = dayOf(at, timeZone);
  const ahead = daysBetween(today, day);
  const locale = getLocale();
  const near = ahead === 0 || ahead === 1 ? new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(ahead, "day") : null;
  const said = near ? near.slice(0, 1).toLocaleUpperCase(locale) + near.slice(1)
    : ahead > 1 && ahead < 7 ? tr("standing.matter.weekdays").split("|")[(civilDate(day).getUTCDay() + 6) % 7]! : labels.date(day);
  const words = tr("standing.matter.dayAt", { day: said, time: labels.time(at) });
  // "О" before a vowel is "об", and eleven is the one hour that begins with one.
  return locale.startsWith("uk") ? words.replace(/ о 11:/, " об 11:") : words;
}

export function sayOf({ matter: { line: said, until }, session, move: { state, at } }: MatterItem, time: MatterTime, informal = false): string {
  const line = said && together(said);
  switch (state) {
    case "question": return line ?? tr("standing.matter.question");
    case "permission": return tr("standing.matter.permission");
    case "failed": return tr("standing.matter.failed");
    case "paused": return tr("standing.matter.paused");
    case "late": return tr("standing.matter.late", { when: whenOf(until ?? at ?? 0, time) });
    case "result": return line ?? tr("standing.matter.result");
    // Its question has been answered: the words of the question are the past.
    case "working": return line ? (asks(line) ? tr("standing.matter.minds") : line)
      : session?.lastTurnAt === undefined ? tr("standing.matter.begins") : tr("standing.matter.working", { when: whenOf(session.lastTurnAt, time) });
    case "waiting": return line ?? trTo(informal, "standing.matter.waiting");
    case "planned": return agreedOf(at!, time);
    case "after": return tr("standing.matter.after");
    case "resumes": return tr("standing.matter.resumes", { when: whenOf(at!, time) });
    case "wakes": return line ?? tr("standing.matter.wakes");
    case "offline": return tr("standing.matter.offline");
    case "unknown": return line ?? tr("standing.matter.unknown");
    case "closed": return line && !asks(line) ? line : tr("standing.matter.closed");
    case "done": return line ?? tr("standing.matter.done");
    case "nothing": return line ?? tr("standing.matter.nothing");
  }
}

/** The moment at the end of a row: the deadline, when it goes on, or since when. */
export function stampOf({ matter, move }: MatterItem, time: MatterTime): string | null {
  // These name their moment in words.
  if (move.turn === "it" || move.state === "late" || move.state === "planned" || move.state === "resumes" || move.state === "unknown" || move.state === "offline") return null;
  if (move.turn === "theirs") return move.at ? tr("standing.matter.until", { when: whenOf(move.at, time) }) : null;
  return move.turn === "time" ? (move.at ? whenOf(move.at, time) : null) : whenOf(matter.closedAt ?? matter.spokeAt, time);
}
