/**
 * A suggestion about a practice the person already has: what will be different
 * about it, or that it leaves the plan. The tool writes it, the store keeps it,
 * and approval changes the practice where it stands: what was done stays with it.
 */
import type { DatabaseSync } from "node:sqlite";
import type { JsonObject } from "@polyth/contracts";
import type { CoachRoutine, CoachRoutineCadence } from "./index.ts";
import {
  parseCadence, parseEasy, parseMinuteOfDay, parseMinutes, parseSteps, parseTitle, unwrap,
  type CoachEasyVersion, type CoachStep,
} from "./practice.ts";

/** What can be told of a practice; `null` is "none". */
export interface PracticeFacts {
  title: string;
  cadence: CoachRoutineCadence;
  preferredMinuteOfDay: number | null;
  minutes: number | null;
  steps: CoachStep[] | null;
  easy: CoachEasyVersion | null;
}

/** The payload of a `routine-change` proposal. */
export interface PracticeChange {
  routineId: string;
  /** The practice as the person knows it, not a new name. */
  title: string;
  /** Only what will be different. */
  change?: Partial<PracticeFacts>;
  /** What stands there now. Never stored: the practice may change while the suggestion waits. */
  was?: Partial<PracticeFacts>;
  /** It leaves the plan. */
  end?: true;
  /** Practices it takes the place of; they leave the plan. */
  insteadOf?: Array<{ id: string; title: string }>;
}

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const orNone = <T>(parse: (value: unknown) => T | Error) => (value: unknown): T | null | Error => (value === null ? null : parse(value));

const RULES: { [Key in keyof PracticeFacts]: (value: unknown) => PracticeFacts[Key] | Error } = {
  title: parseTitle,
  cadence: parseCadence,
  preferredMinuteOfDay: orNone(parseMinuteOfDay),
  minutes: orNone(parseMinutes),
  steps: orNone((value) => { const steps = parseSteps(value); return steps instanceof Error || steps.length ? steps : null as never; }),
  easy: orNone(parseEasy),
};

/** The facts a message names, checked; throws on the first that will not do. */
export function readPracticeFacts(input: Readonly<Record<string, unknown>>): Partial<PracticeFacts> {
  const out: Record<string, unknown> = {};
  for (const [key, rule] of Object.entries(RULES)) if (input[key] !== undefined) out[key] = unwrap<unknown>(rule(input[key]));
  return out as Partial<PracticeFacts>;
}

export const practiceFactsOf = (practice: Pick<CoachRoutine, keyof PracticeFacts>): PracticeFacts => ({
  title: practice.title, cadence: practice.cadence, preferredMinuteOfDay: practice.preferredMinuteOfDay ?? null,
  minutes: practice.minutes ?? null, steps: practice.steps ?? null, easy: practice.easy ?? null,
});

const isSame = (one: unknown, other: unknown): boolean => JSON.stringify(one) === JSON.stringify(other);

/** What the coach asks for, held against the practice as it is. Throws when nothing is left to decide. */
export function practiceChangeOf(find: (id: string) => CoachRoutine | undefined, input: JsonObject): PracticeChange {
  const practice = (id: unknown): CoachRoutine => {
    const found = typeof id === "string" ? find(id) : undefined;
    if (!found) throw fail("not-found", `there is no practice "${String(id)}"; take the id from coach_read_context`);
    if (found.status !== "active") throw fail("conflict", `the practice "${found.title}" is no longer in the plan`);
    return found;
  };
  const { id: routineId, title, ...now } = practice(input.routineId);
  const facts = practiceFactsOf({ title, ...now });
  const asked = readPracticeFacts(input);
  // The coach is not shown the cues: a step it leaves under its name keeps its own.
  const cues = new Map(facts.steps?.map((step) => [step.title, step.cue]));
  if (asked.steps) asked.steps = asked.steps.map((step) => { const cue = step.cue ?? cues.get(step.title); return cue ? { ...step, cue } : step; });
  const change = Object.fromEntries(Object.entries(asked)
    .filter(([key, value]) => !isSame(value, facts[key as keyof PracticeFacts]))) as Partial<PracticeFacts>;
  const others = Array.isArray(input.insteadOf) ? input.insteadOf : input.insteadOf === undefined || input.insteadOf === null ? [] : [input.insteadOf];
  const insteadOf = [...new Set(others)].filter((id) => id !== routineId).map((id) => { const other = practice(id); return { id: other.id, title: other.title }; });
  const changes = Object.keys(change).length > 0;
  if (input.end === true) {
    if (changes || insteadOf.length) throw fail("invalid-input", "a practice that leaves the plan is not changed as well: send only routineId, end and reason");
    return { routineId, title, end: true };
  }
  if (!changes && !insteadOf.length) throw fail("invalid-input", "nothing would change: the practice is like this already");
  return { routineId, title, ...(changes ? { change } : {}), ...(insteadOf.length ? { insteadOf } : {}) };
}

/** Practices the person has that a new one would double: under the same name, or at the same time of a shared day. */
export function practicesBeside(practices: readonly CoachRoutine[], wanted: Partial<PracticeFacts>): CoachRoutine[] {
  const daysOf = (cadence: CoachRoutineCadence | undefined): readonly number[] => (cadence?.kind === "weekly" ? cadence.days : [0, 1, 2, 3, 4, 5, 6]);
  const nameOf = (title = ""): string => title.trim().toLocaleLowerCase();
  const start = wanted.preferredMinuteOfDay ?? undefined;
  return practices.filter((one) => {
    if (nameOf(one.title) === nameOf(wanted.title)) return true;
    const from = one.preferredMinuteOfDay;
    if (from === undefined || start === undefined) return false;
    return from < start + (wanted.minutes ?? 1) && start < from + (one.minutes ?? 1)
      && daysOf(one.cadence).some((day) => daysOf(wanted.cadence).includes(day));
  });
}

/** Suggestions with nothing left to change, for their practices have left the plan, are no longer offered. */
export function dropMootChanges(db: DatabaseSync, at: number, told: (proposalId: string) => void): void {
  const inPlan = (id: string): boolean => !!db.prepare("SELECT 1 AS ok FROM coach_routines WHERE id = ? AND status = 'active'").get(id);
  const waiting = db.prepare("SELECT id, payload FROM coach_proposals WHERE status = 'pending' AND type = 'routine-change'").all() as unknown as Array<{ id: string; payload: string }>;
  for (const { id, payload } of waiting) {
    const { routineId, change, end, insteadOf } = JSON.parse(payload) as PracticeChange;
    if (inPlan(routineId) && (change || end || insteadOf?.some((other) => inPlan(other.id)))) continue;
    db.prepare("UPDATE coach_proposals SET status = 'expired', updated_at = ? WHERE id = ?").run(at, id);
    told(id);
  }
}
