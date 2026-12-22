import type { CoachCommitment, CoachHeld, CoachPracticeHold, CoachStore } from "./index.ts";

export interface CoachHeldEntry extends CoachHeld {
  id: string;
  title: string;
}

/** Whether a hold applies to one local day: today's hold only that day, else from its day on until lifted. */
export const holdAppliesOn = (hold: CoachPracticeHold, dayKey: string): boolean =>
  hold.releasedAt === undefined && (hold.scope === "today" ? hold.dateKey === dayKey : dayKey >= hold.dateKey);

/** After strong pain all of it rests, the easier version too. No day ends it: on `reviewOn` it is asked about, and only the answer does. */
const weight = (hold: CoachPracticeHold): number => (hold.doctor ? 2 : hold.whole ? 1 : 0);

/** The hold on an item for a day, if any: the strictest one, then the newest. */
export const activeHoldFor = (holds: readonly CoachPracticeHold[], itemId: string, dayKey: string): CoachPracticeHold | undefined =>
  holds
    .filter((hold) => hold.itemId === itemId && holdAppliesOn(hold, dayKey))
    .sort((a, b) => weight(b) - weight(a) || b.createdAt - a.createdAt)[0];

/** The one check for the easier version: not for what hurt today, not after strong pain, not before a doctor's word. */
export const allowsEasier = (held: Pick<CoachHeld, "scope" | "doctor" | "whole"> | undefined): boolean =>
  held?.scope !== "today" && !held?.doctor && !held?.whole;

/** Done step by step, so a hold on everything holds it; any other task is an errand to the coach. */
export const isPracticeTask = ({ steps, easy }: Pick<CoachCommitment, "steps" | "easy">): boolean => !!steps?.length || !!easy;

/** What home puts beside an item that is held. */
export const heldView = (hold: CoachPracticeHold): CoachHeld => ({
  reason: hold.reason,
  since: hold.createdAt,
  scope: hold.scope,
  ...(hold.reviewOn ? { reviewOn: hold.reviewOn } : {}),
  ...(hold.doctor ? { doctor: true as const } : {}),
  ...(hold.whole ? { whole: true as const } : {}),
});

/** Everything that waits today, with its name: also a practice of another day. */
export function heldToday(store: CoachStore, holds: readonly CoachPracticeHold[], dayKey: string): CoachHeldEntry[] {
  const out = new Map<string, CoachHeldEntry>();
  for (const { itemId } of holds) {
    if (out.has(itemId)) continue;
    const hold = activeHoldFor(holds, itemId, dayKey);
    if (!hold) continue;
    const routine = store.getRoutine(itemId);
    const task = routine ? undefined : store.getCommitment(itemId);
    const title = routine?.status === "active" ? routine.title : task?.status === "open" ? task.title : undefined;
    if (title) out.set(itemId, { id: itemId, title, ...heldView(hold) });
  }
  return [...out.values()];
}

/** While strong pain or a warning sign stands, the first thing the coach's model reads. */
export function noLoad(held: readonly CoachHeldEntry[]): { noLoadUntil: string; rule: string } | undefined {
  const doctor = held.some((one) => one.doctor);
  const day = held.flatMap((one) => (one.whole && one.reviewOn ? [one.reviewOn] : [])).sort().at(-1);
  if (!doctor && !day) return undefined;
  return {
    noLoadUntil: doctor ? "a doctor has said they may go on" : `the person has answered how it is now (asked on ${day}); the day alone changes nothing`,
    rule: "Plan, propose or remind of no physical load at all, not even an easier version. A plain task may be load too (swimming, a long walk, carrying): do not plan one, and offer to put off those already there.",
  };
}
