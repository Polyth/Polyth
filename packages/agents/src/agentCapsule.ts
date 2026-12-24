// A session's handover summary ("capsule"), built from its run records without
// any model. Pure and browser-safe. The text quotes the person and the agent:
// whoever puts it into a prompt frames it as data.
import { clip, formatWhen, journalNotes, noteText } from "./agentPrompt.ts";
import { openNeeds } from "./agentReport.ts";
import type { ScheduleRunRecord } from "./index.ts";

export const CAPSULE_LIMIT = 1200;
const WORDS_LIMIT = 200;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const newestFirst = (runs: readonly ScheduleRunRecord[]): ScheduleRunRecord[] =>
  [...runs].sort((a, b) => b.startedAt - a.startedAt);

function exchangeLine(run: ScheduleRunRecord, timeZone: string | undefined): string {
  const words = oneLine(run.input ?? "");
  return [
    `- ${formatWhen(run.startedAt, timeZone).slice(0, 16)}`,
    ...(words ? [`person: “${clip(words, WORDS_LIMIT)}”`] : []),
    noteText(run),
  ].join(" · ");
}

/** Runs of one session, any order. Undefined when none has something to say. */
export function capsuleFromRuns(
  runs: readonly ScheduleRunRecord[],
  timeZone?: string,
  limit = CAPSULE_LIMIT,
): string | undefined {
  const history = newestFirst(runs);
  const lines = journalNotes(history, history.length).reverse().map((run) => exchangeLine(run, timeZone));
  if (!lines.length) return undefined;
  // Needs age against the cell's own last activity, so the text does not depend
  // on when it is built.
  const last = Math.max(...history.map((run) => run.finishedAt ?? run.startedAt));
  const needs = openNeeds(history, last).map((need) => `Still open: ${oneLine(need.text)}`);
  let dropped = 0;
  const text = (): string => [
    ...(dropped ? [`… (${dropped} earlier exchanges)`] : []),
    ...lines.slice(dropped),
    ...needs,
  ].join("\n");
  while (text().length > limit && dropped < lines.length - 1) dropped += 1;
  return clip(text(), limit);
}

/** Does this cell merit a model digest: the person spoke in it, or it holds two or more visible runs. */
export function needsModelDigest(runs: readonly ScheduleRunRecord[]): boolean {
  return runs.some((run) => !!run.input?.trim()) || journalNotes(runs, 2).length >= 2;
}

/** `history` grouped by session, for backfill and for building a cell's capsule. */
export function runsBySession(history: readonly ScheduleRunRecord[]): Map<string, ScheduleRunRecord[]> {
  const groups = new Map<string, ScheduleRunRecord[]>();
  for (const run of history) {
    if (!run.sessionId) continue;
    const group = groups.get(run.sessionId);
    if (group) group.push(run);
    else groups.set(run.sessionId, [run]);
  }
  return groups;
}
