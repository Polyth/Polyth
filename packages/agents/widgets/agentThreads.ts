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
    if (!run.sessionId) continue;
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
