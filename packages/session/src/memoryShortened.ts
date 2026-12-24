// How often the agent lost the exact older messages of a chat, and why last.
// Read from the few events that mark it, never from the whole history.
import type { MemoryShortenedDto, MemoryShortenedReason, SessionEvent, SessionPersistence } from "@polyth/contracts";
import { polythCompactionForEpoch } from "./compaction.ts";
import { replacedBecause, replacedOnSameHarness, type RuntimeEpochReplacedBecause } from "./recovery.ts";

type MarkLog = Pick<SessionPersistence, "latestSeq" | "events" | "eventsOfTypes">;

const MARKS = ["session/compacted", "runtime/epoch-replaced", "harness/switch-requested", "harness/switched"];
const REWIND_REQUEST = /^rewind\b/;
const PAGE = 500;

const REASON: Record<RuntimeEpochReplacedBecause, MemoryShortenedReason> = {
  "working-copy": "copy",
  project: "project",
  switched: "agent",
  "private-ended": "process",
  "process-ended": "process",
  unverified: "process",
  "state-unknown": "process",
  confirmed: "process",
};

async function read(log: MarkLog, sessionId: string, types: readonly string[], after: number, through: number, limit: number): Promise<SessionEvent[]> {
  if (log.eventsOfTypes) return log.eventsOfTypes(sessionId, types, after, through, limit);
  return (await log.events(sessionId, after)).filter((event) => event.seq <= through && types.includes(event.type)).slice(0, limit);
}

function reasonOf(marks: readonly SessionEvent[], index: number): MemoryShortenedReason {
  const marker = marks[index]!;
  const next = marks.findIndex((event, at) => at > index && event.type === "runtime/epoch-replaced");
  const after = marks.slice(index + 1, next < 0 ? undefined : next);
  if (replacedOnSameHarness(marker, after)) {
    const request = marks.slice(0, index).findLast((event) => event.type === "harness/switch-requested");
    return REWIND_REQUEST.test(String((request?.data as { reason?: unknown } | undefined)?.reason ?? "")) ? "rewind" : "process";
  }
  const because = replacedBecause(marker, after);
  return because ? REASON[because] : "process";
}

/** One per compaction, and one per replaced native conversation that held an
 *  answer. A history that was copied, or a conversation replaced before the agent
 *  answered in it, lost nothing. A compaction made by Polyth also replaces the
 *  conversation; that pair is one compaction. */
export async function memoryShortened(log: MarkLog, sessionId: string): Promise<MemoryShortenedDto> {
  const through = await log.latestSeq(sessionId);
  const marks: SessionEvent[] = [];
  for (let after = 0; after < through;) {
    const page = await read(log, sessionId, MARKS, after, through, PAGE);
    marks.push(...page);
    if (page.length < PAGE) break;
    after = page.at(-1)!.seq;
  }
  let shortened = 0;
  let last: MemoryShortenedDto["last"];
  // Where the conversation the agent holds now began, and whether it is known
  // to hold anything already.
  let since = 0;
  let holds = false;
  for (const [index, event] of marks.entries()) {
    if (event.type === "session/compacted") {
      shortened += 1;
      last = { at: event.time, reason: "compacted" };
      holds = true;
      continue;
    }
    if (event.type !== "runtime/epoch-replaced" || (event.data as { history?: unknown }).history === "copied") continue;
    if (polythCompactionForEpoch(marks, event.seq)) continue;
    holds ||= (await read(log, sessionId, ["assistant/message"], since, event.seq, 1)).length > 0;
    if (holds) {
      shortened += 1;
      last = { at: event.time, reason: reasonOf(marks, index) };
    }
    since = event.seq;
    holds = false;
  }
  return { count: shortened, ...(last ? { last } : {}) };
}
