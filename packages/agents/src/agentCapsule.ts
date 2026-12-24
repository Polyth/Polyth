// A session's handover summary ("capsule"), built from its run records without
// any model. Pure and browser-safe. The text quotes the person and the agent:
// whoever puts it into a prompt frames it as data.
import { CAPSULE_LIMIT, clip, formatWhen, journalNotes, noteText } from "./agentPrompt.ts";
import { openNeeds } from "./agentReport.ts";
import type { ScheduleRunRecord } from "./index.ts";

export { CAPSULE_LIMIT };
const WORDS_LIMIT = 200;
const NEEDS_SHOWN = 3;
const NEED_LIMIT = 160;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
/** The runs of a session that are its exchanges, oldest first: the person spoke, or there is a report to show. */
export function cellExchanges(runs: readonly ScheduleRunRecord[]): ScheduleRunRecord[] {
  return runs
    .filter((run) => run.status !== "running" && run.status !== "skipped" && (!!run.input?.trim() || hasReport(run)))
    .sort((a, b) => a.startedAt - b.startedAt);
}

const hasReport = (run: ScheduleRunRecord): boolean => journalNotes([run]).length > 0;

function exchangeLine(run: ScheduleRunRecord, timeZone: string | undefined): string {
  const words = oneLine(run.input ?? "");
  const answer = hasReport(run) ? noteText(run) : run.status === "ok" ? "" : `no answer (${run.status})`;
  return [
    `- ${formatWhen(run.startedAt, timeZone).slice(0, 16)}`,
    ...(words ? [`person: “${clip(words, WORDS_LIMIT)}”`] : []),
    ...(answer ? [answer] : []),
  ].join(" · ");
}

/** Runs of one session, any order. Undefined when none has something to say. */
export function capsuleFromRuns(
  runs: readonly ScheduleRunRecord[],
  timeZone?: string,
  limit = CAPSULE_LIMIT,
): string | undefined {
  const lines = cellExchanges(runs).map((run) => exchangeLine(run, timeZone));
  if (!lines.length) return undefined;
  const history = [...runs].sort((a, b) => b.startedAt - a.startedAt);
  // Needs age against the cell's own last activity, so the text does not depend
  // on when it is built.
  const last = Math.max(...history.map((run) => run.finishedAt ?? run.startedAt));
  const needs = openNeeds(history, last, NEEDS_SHOWN).map((need) => `Still open: ${clip(oneLine(need.text), NEED_LIMIT)}`);
  let dropped = 0;
  const text = (): string => [
    ...(dropped ? [`… (${dropped} earlier exchanges)`] : []),
    ...lines.slice(dropped),
    ...needs,
  ].join("\n");
  while (text().length > limit && dropped < lines.length - 1) dropped += 1;
  return clip(text(), limit);
}

/** Does this cell merit a model digest: the person spoke in it, or it holds two or more exchanges. */
export function needsModelDigest(runs: readonly ScheduleRunRecord[]): boolean {
  const exchanges = cellExchanges(runs);
  return exchanges.length >= 2 || exchanges.some((run) => !!run.input?.trim());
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
