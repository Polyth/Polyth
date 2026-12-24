// What an agent looks after all the time: no day, no hour, never done. It is
// neither the charter (who the agent is) nor a request for one wake; the list
// is the person's to change at any moment, and every wake of the agent's own
// brings it as it stands. Pure and browser-safe.
import { sameNeed } from "./agentReport.ts";

export interface AgentDuty {
  id: string;
  text: string;
  at: number;
  /** Who put it here; the agent does only when the person asked for it. */
  by: "user" | "agent";
  /** The run whose report took it on (`by: "agent"`). */
  runId?: string;
}

/** Every wake carries the whole list, so it stays one a person can read. */
export const DUTY_LIMIT = 20;
export const DUTY_TEXT_LIMIT = 500;

const err = (message: string, code = "invalid-input"): Error => Object.assign(new Error(message), { code });

/** One duty from untrusted text: a single line, never empty. */
export function dutyText(raw: unknown): string {
  const words = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!words) throw err("say what to look after");
  if (words.length > DUTY_TEXT_LIMIT) throw err(`one thing to look after is limited to ${DUTY_TEXT_LIMIT} characters`);
  return words;
}

const sameText = (a: string, b: string): boolean => a.toLocaleLowerCase() === b.toLocaleLowerCase();

export function addDuty(duties: readonly AgentDuty[], text: unknown, made: Pick<AgentDuty, "id" | "at">): AgentDuty[] {
  const words = dutyText(text);
  if (duties.some((duty) => sameText(duty.text, words))) throw err("it is already on the list");
  if (duties.length >= DUTY_LIMIT) throw err(`an agent looks after at most ${DUTY_LIMIT} things`);
  return [...duties, { ...made, text: words, by: "user" }];
}

/** New words make it the person's, so a report read again leaves it alone. */
export function changeDuty(duties: readonly AgentDuty[], id: string, text: unknown): AgentDuty[] {
  const duty = duties.find((one) => one.id === id);
  if (!duty) throw err("it is no longer on the list", "not-found");
  const words = dutyText(text);
  if (words === duty.text) return [...duties];
  if (duties.some((one) => one !== duty && sameText(one.text, words))) throw err("it is already on the list");
  return duties.map((one) => (one === duty ? { id: one.id, text: words, at: one.at, by: "user" as const } : one));
}

export function dropDuty(duties: readonly AgentDuty[], id: string): AgentDuty[] {
  if (!duties.some((duty) => duty.id === id)) throw err("it is no longer on the list", "not-found");
  return duties.filter((duty) => duty.id !== id);
}

/** The whole list at once (the agents tool). What stays keeps its record. */
export function setDuties(duties: readonly AgentDuty[], raw: unknown, made: () => Pick<AgentDuty, "id" | "at">): AgentDuty[] {
  if (!Array.isArray(raw)) throw err("duties must be a list of texts");
  let next: AgentDuty[] = [];
  for (const text of raw) {
    const words = dutyText(text);
    if (next.some((duty) => sameText(duty.text, words))) continue;
    const known = duties.find((duty) => sameText(duty.text, words));
    next = known && next.length < DUTY_LIMIT ? [...next, known] : addDuty(next, words, made());
  }
  return next;
}

/** What a conversation with the person changed: `Let go:` lines first, then
 *  `Look after:`. A report read again replaces what the same run took on. */
export function relayDuties(
  duties: readonly AgentDuty[],
  said: { lookAfter: readonly string[]; letGo: readonly string[] },
  run: { runId: string; at: number; newId(): string },
): AgentDuty[] {
  const own = duties.filter((duty) => duty.runId === run.runId);
  let next = duties.filter((duty) => duty.runId !== run.runId);
  for (const words of said.letGo) {
    // Its exact words, else the one it opens with: never two for one line.
    const gone = next.find((duty) => sameText(duty.text, words)) ?? next.find((duty) => sameNeed(duty.text, words));
    if (gone) next = next.filter((duty) => duty !== gone);
  }
  for (const text of said.lookAfter) {
    if (next.length >= DUTY_LIMIT) break;
    if (next.some((duty) => sameNeed(duty.text, text))) continue;
    next.push(own.find((duty) => duty.text === text) ?? { id: run.newId(), text, at: run.at, by: "agent", runId: run.runId });
  }
  return next;
}
