// The limit on a whole work: dollars for the main chat and everyone it opened.
// Once they are spent no helper starts; those at work finish, and then Polyth
// asks the person. All of it is in the main chat's own log, so a restart
// forgets nothing.
import type { SessionEvent } from "@polyth/contracts";
import { byPerson, WORK_LIMIT_MAX, WORK_PACKAGE_ID } from "./work.ts";

/** `cost` (absent: no limit) and what was `spent` then. */
export const LIMIT_SET = "work/limit-set";
/** A helper was not started because the limit is spent. */
export const LIMIT_HELD = "work/limit-held";
/** The host counts these as a question to the person. */
export const ASK_OPENED = "ask/opened";
export const ASK_CLOSED = "ask/closed";

export const LIMIT_EVENTS = [LIMIT_SET, LIMIT_HELD, ASK_OPENED, ASK_CLOSED, "user/message", "session/forked"] as const;

/** `raise`: there is money to go on with. `finish`: the person wants it ended.
 *  `said`: they wrote in the chat instead. `off`: nobody can answer while the
 *  package is switched off; it asks again when it is on. */
export type LimitAnswer = "raise" | "finish" | "said" | "off";

export interface LimitState {
  cost?: number;
  /** A start was refused and nobody has decided since. */
  held: boolean;
  /** The person chose to finish, and has asked for nothing since. */
  finishing: boolean;
  /** The question that is open in the log. `said`: the person wrote in the chat
   *  instead, so it waits for nobody and is only to be closed. */
  ask?: { id: string; spent: number; at: number; said?: true };
}

const amount = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;

export const roomFor = (cost: number | undefined, spent: number): boolean => cost === undefined || spent < cost;

export function limitState(events: readonly SessionEvent[]): LimitState {
  let state: LimitState = { held: false, finishing: false };
  let told: unknown;
  for (const event of events) {
    const { type, data } = event;
    // A fork begins with its source's log; the limit stays with the source.
    if (type === "session/forked") state = { held: false, finishing: false };
    else if (type === LIMIT_SET) {
      const cost = amount(data.cost);
      const { cost: _before, ...kept } = state;
      state = { ...kept, ...(cost !== undefined ? { cost } : {}) };
      if (roomFor(cost, amount(data.spent) ?? 0)) { state.held = false; state.finishing = false; }
    } else if (type === LIMIT_HELD) state.held = true;
    else if (type === "user/message") {
      if (!byPerson(event)) continue;
      // New words are a new wish; the ones that told it to finish are not.
      if (data.text !== told) state.finishing = false;
      // They answer what was refused until now, never what is refused later.
      if (state.ask) { state.ask.said = true; state.held = false; }
    } else if (data.source !== WORK_PACKAGE_ID || typeof data.requestId !== "string") continue;
    else if (type === ASK_OPENED) state.ask = { id: data.requestId, spent: amount(data.spent) ?? 0, at: event.time };
    else {
      delete state.ask;
      if (data.answer === "finish") { state.held = false; state.finishing = true; told = data.say; }
    }
  }
  return state;
}

/** A limit as a person gives it: whole dollars, or null for none. */
export const limitCost = (value: unknown): number | null | undefined =>
  value === null ? null
    : typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= WORK_LIMIT_MAX ? value : undefined;

const dollars = (value: number): string => `$${value.toFixed(Number.isInteger(value) ? 0 : 2)}`;

/** Why a helper is not started, and what its agent is to do instead. */
export const refusal = (cost: number, spent: number, finishing: boolean): { reason: string; advice: string } => ({
  reason: `Not started: the limit of this work is spent (${dollars(spent)} of ${dollars(cost)}).`,
  advice: [
    "Until the person raises it, no helper or other chat starts and a helper at rest gets no new task. Helpers at work finish what they have.",
    "Do not do that work yourself and do not look for another way to hand it off. Bring in what is finished: merge it or drop it.",
    finishing
      ? "The person has already chosen to finish: tell them in a sentence or two what is done and what is left, and end your turn."
      : "Then say in a sentence or two what is done and what is left, and end your turn. Polyth asks the person whether to go on, and their answer comes to the main chat of this work.",
  ].join("\n"),
});

/** The question for readers of the log that have no card for it. */
export const askText = (cost: number, spent: number): string =>
  `The limit of this work is spent (${dollars(spent)} of ${dollars(cost)}). Go on with a higher limit, or finish?`;
