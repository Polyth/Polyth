// The agent's conversations as its menus name them: its sessions, newest
// first, and where the person's next message goes. DOM-free so it is tested
// directly.
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";

/** The session the person's next message goes on in, if any. */
export function continuesInto(followUp: ScheduleTaskDto["followUp"] | undefined, now = Date.now()): string | undefined {
  if (!followUp?.sessionId) return undefined;
  if (typeof followUp.until === "number" && now > followUp.until) return undefined;
  return followUp.sessionId;
}

/** One of the agent's conversations (sessions), for its "Conversations" menu. */
export interface AgentConversationRef {
  sessionId: string;
  startedAt: number;
  lastAt: number;
  runs: number;
  live: boolean;
  /** What it began with: the person's first words or the first headline. */
  topic?: string;
}

/** The first line of what a run began with, for naming its conversation. */
const openingWords = (run: ScheduleRunDto): string | undefined =>
  (run.input ?? run.headline)?.split("\n").find((line) => line.trim())?.trim().slice(0, 120) || undefined;

/** The agent's conversations, newest first, from its bounded journal. */
export function agentConversations(task: Pick<ScheduleTaskDto, "history">, limit = 12): AgentConversationRef[] {
  const bySession = new Map<string, AgentConversationRef>();
  const runs = [...(task.history ?? [])].sort((a, b) => a.startedAt - b.startedAt);
  for (const run of runs) {
    // A light check's short conversation is not one to go on in.
    if (!run.sessionId || run.light) continue;
    const at = run.finishedAt ?? run.startedAt;
    const known = bySession.get(run.sessionId);
    if (known) {
      known.lastAt = Math.max(known.lastAt, at);
      known.runs += 1;
      known.live ||= run.status === "running";
      if (!known.topic) {
        const topic = openingWords(run);
        if (topic) known.topic = topic;
      }
    } else {
      const topic = openingWords(run);
      bySession.set(run.sessionId, {
        sessionId: run.sessionId, startedAt: run.startedAt, lastAt: at, runs: 1, live: run.status === "running",
        ...(topic ? { topic } : {}),
      });
    }
  }
  return [...bySession.values()].sort((a, b) => b.lastAt - a.lastAt).slice(0, limit);
}

export type SegmentReason = "time" | "size" | "topic" | "instructions" | "asked";

/** Where the talk went on in another session: before this run. */
export interface SegmentBreak {
  beforeRunId: string;
  sessionId: string;
  previousSessionId: string;
  reason?: SegmentReason;
  /** It went back to a session that had already been talked in. */
  returned?: boolean;
}

const REASONS: Partial<Record<NonNullable<ScheduleRunDto["fresh"]>, SegmentReason>> = {
  idle: "time", "context-full": "size", compacted: "size", "topic-changed": "topic",
  "instructions-changed": "instructions", asked: "asked", closed: "asked",
};

/** The breaks between the runs `shows` keeps. Why a session began is told by
 *  its first run, which may be one that shows nothing. */
export function segmentBreaks(history: readonly ScheduleRunDto[], shows: (run: ScheduleRunDto) => boolean = () => true): SegmentBreak[] {
  const breaks: SegmentBreak[] = [];
  const began = new Map<string, ScheduleRunDto>();
  const shown = new Set<string>();
  let previous: string | undefined;
  for (const run of [...history].sort((a, b) => a.startedAt - b.startedAt)) {
    const { sessionId } = run;
    // A light check runs beside the talk, which goes on as it was.
    if (!sessionId || run.light) continue;
    if (!began.has(sessionId)) began.set(sessionId, run);
    if (!shows(run)) continue;
    if (previous && sessionId !== previous) {
      const returned = shown.has(sessionId);
      const why = returned ? undefined : began.get(sessionId)!.fresh ?? began.get(sessionId)!.rotated;
      const reason = why && REASONS[why];
      breaks.push({
        beforeRunId: run.runId, sessionId, previousSessionId: previous,
        ...(reason ? { reason } : {}), ...(returned ? { returned } : {}),
      });
    }
    shown.add(sessionId);
    previous = sessionId;
  }
  return breaks;
}
