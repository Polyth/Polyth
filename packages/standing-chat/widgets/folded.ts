// The days a person folded, as this device remembers them: the last ones of a
// stream of bubbles open by themselves, and a folded one stays folded.
const KEY = "polyth.standing.folded:";
/** More than anybody folds by hand within the days that open by themselves. */
const KEPT = 30;
/** How many past days open by themselves. */
export const OPEN_DAYS = 2;

export interface StandingFoldedDays {
  has(day: string): boolean;
  set(day: string, folded: boolean): void;
}

export function foldedDays(stream: string): StandingFoldedDays {
  const key = KEY + stream;
  let days: string[] = [];
  try {
    const kept: unknown = JSON.parse(globalThis.localStorage?.getItem(key) ?? "[]");
    if (Array.isArray(kept)) days = kept.filter((day): day is string => typeof day === "string");
  } catch { /* a preference only */ }
  return {
    has: (day) => days.includes(day),
    set(day, folded) {
      days = days.filter((one) => one !== day);
      if (folded) days = [...days, day].sort().slice(-KEPT);
      try { globalThis.localStorage?.setItem(key, JSON.stringify(days)); } catch { /* a preference only */ }
    },
  };
}
