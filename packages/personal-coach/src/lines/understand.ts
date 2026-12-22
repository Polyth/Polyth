/** Numbers and hours in the person's own words. What is not plainly one of them is not guessed. Pure. */
import { INTAKE_MINUTES } from "../intake.ts";

const plain = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");

const HOUR_WORDS = /^(година|годину|hour|an hour|one hour)$/;
const HALF_HOUR = /^(пів ?години|півгодини|half an hour|half hour)$/;
const MINUTES = /^(?:десь |приблизно |до |близько |about |around |up to |maybe )?(\d{1,3}) ?(хв|хвилин|хвилини|хвилину|мінут|min|mins|minutes|minute|m|год|година|години|годин|h|hour|hours)?$/;

/** The time a day the person has: the longest one offered that is not longer than what they said. */
export function minutesIn(text: string): { minutes: (typeof INTAKE_MINUTES)[number]; exact: boolean } | undefined {
  const said = plain(text);
  let minutes: number | undefined;
  if (HOUR_WORDS.test(said)) minutes = 60;
  else if (HALF_HOUR.test(said)) minutes = 30;
  else {
    const found = MINUTES.exec(said);
    if (found) minutes = Number(found[1]) * (found[2] && /^(год|h)/.test(found[2]) ? 60 : 1);
  }
  if (minutes === undefined) return undefined;
  const fits = INTAKE_MINUTES.filter((one) => one <= minutes!).at(-1);
  return fits === undefined ? undefined : { minutes: fits, exact: fits === minutes };
}

const CLOCK = /^(?:щодня |every day )?(?:о|об|at|з|після|after|from|around|близько)? ?(\d{1,2})(?:[:.](\d{2}))? ?(ранку|рання|дня|вечора|a\.?m|p\.?m|годині|година)?$/;

/** A clock time as a minute of the day. */
export function clockIn(text: string): number | undefined {
  const found = CLOCK.exec(plain(text));
  if (!found) return undefined;
  let hour = Number(found[1]);
  const minute = Number(found[2] ?? 0);
  const part = found[3] ?? "";
  if (/^(дня|вечора|p)/.test(part) && hour >= 1 && hour < 12) hour += 12;
  if (/^a/.test(part) && hour === 12) hour = 0;
  return hour <= 23 && minute <= 59 ? hour * 60 + minute : undefined;
}

export const partOfDay = (minute: number): "morning" | "midday" | "evening" =>
  minute < 11 * 60 ? "morning" : minute < 17 * 60 ? "midday" : "evening";

/** "No" to whether anything has to be taken care of. Only these words: anything longer may hold a health fact. */
export const saysNothing = (text: string): boolean =>
  /^(ні|нi|нема|немає|нічого|нічого немає|нічого такого|no|nope|none|nothing|nothing special)$/.test(plain(text));
