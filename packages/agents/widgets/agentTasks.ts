// What stands on an agent's task page: what waits for the person first, then
// what the agent itself is to do and when. DOM-free, so it is tested directly.
import type { AgentEventSourceDto, AgentProposalDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { sameNeed, type OpenNeed } from "../src/agentReport.ts";
import { cadenceOfTask } from "../src/plannerTask.ts";
import type { AttentionItem } from "./agentFailure.ts";
import { agentLive, type AgentLive } from "./agentLive.ts";
import { agentState, heartbeatRests, triggerSentence } from "./agentModel.ts";
import { capital, timeOf } from "./agentDates.ts";
import { formatWake, trippedLine } from "./agentTime.ts";
import { recurrenceSummary } from "./plannerShared.ts";

export type AskedNotice = Extract<AttentionItem, { kind: "route" | "approval" }>;

/** One thing that waits for the person. */
export type Ask =
  /** A run at work stands still until it is answered. */
  | { kind: "request"; key: string; waits: AgentLive["waiting"][number] }
  /** The newest run could not go on, and only the person can clear it. */
  | { kind: "notice"; key: string; notice: AskedNotice }
  /** What a report asked for. */
  | { kind: "need"; key: string; need: OpenNeed }
  /** A change a review of the agent's work proposed. */
  | { kind: "proposal"; key: string; proposal: AgentProposalDto };

/** Everything that waits, most urgent first: what holds a run, what stopped
 *  the newest one, what the reports asked, newest first, then what a review
 *  proposed. An agent that stopped waking is not here: the page's heading says
 *  it, with the way on. */
export function asksOf({ live, attention, needs, answered, proposals = [] }: {
  live: Pick<AgentLive, "waiting">;
  attention: readonly AttentionItem[];
  /** Newest first. */
  needs: readonly OpenNeed[];
  /** Live requests that have just been answered. */
  answered: ReadonlyMap<string, string>;
  proposals?: readonly AgentProposalDto[];
}): Ask[] {
  return [
    ...live.waiting.filter(({ request }) => !answered.has(request.requestId)).map((waits): Ask => ({ kind: "request", key: `request-${waits.request.requestId}`, waits })),
    ...attention.flatMap((item): Ask[] => (item.kind === "route" || item.kind === "approval" ? [{ kind: "notice", key: item.key, notice: item }] : [])),
    ...needs.map((need): Ask => ({ kind: "need", key: `need-${need.runId}-${need.index}`, need })),
    ...proposals.map((proposal): Ask => ({ kind: "proposal", key: `proposal-${proposal.id}`, proposal })),
  ];
}

/** A later report may ask the same again: it is still that request. */
export const sameAsk = (a: Ask, b: Ask): boolean =>
  a.key === b.key || (a.kind === "need" && b.kind === "need" && sameNeed(a.need.text, b.need.text));

/** The cards of one visit: what has been answered keeps its place, and what
 *  is asked meanwhile comes last, so nothing moves under the finger. */
export function keepDeck(deck: readonly Ask[], asks: readonly Ask[]): Ask[] {
  const left = [...asks];
  const kept = deck.map((ask) => {
    const at = left.findIndex((one) => sameAsk(one, ask));
    return at < 0 ? ask : left.splice(at, 1)[0]!;
  });
  return [...kept, ...left];
}

/** The card to show once the one at `from` is answered: the next that still waits, else the first. */
export function nextAsk(deck: readonly Ask[], from: number, waits: (ask: Ask) => boolean): number | null {
  for (let step = 1; step < deck.length; step += 1) {
    const at = (from + step) % deck.length;
    if (waits(deck[at]!)) return at;
  }
  return null;
}

/** The wake that does the agent's tasks: the scheduled one, for a light check
 *  leaves them to it; a check of an agent that has no schedule. */
export function taskWake(agent: ScheduleTaskDto): AgentLive["nextWake"] {
  const next = agentLive(agent).nextWake;
  return next && !agent.manualOnly && typeof agent.nextRunAt === "number" ? { at: agent.nextRunAt, kind: "schedule" } : next;
}

/** When something added for the next wake will be done. */
export function nextTimeWords(agent: ScheduleTaskDto, now: number): string {
  const next = taskWake(agent);
  return next ? capital(formatWake(next.at, now)) : tr("agents.tasks.nextTime");
}

/** When the agent does its tasks, how often, and why it will not by itself. */
export function wakeWords(agent: ScheduleTaskDto, now: number, { nameOf, sources }: {
  /** Another agent's name, for one that wakes after it. */
  nameOf(id: string): string;
  sources: readonly AgentEventSourceDto[];
}): { title: string; how: string | null; hint: string | null } {
  const { running } = agentLive(agent);
  if (running) return { title: tr("agents.plan.working"), how: tr("agents.plan.sinceValue", { time: timeOf(running.startedAt) }), hint: null };
  const next = taskWake(agent);
  if (next) {
    const cadence = agent.manualOnly ? null : cadenceOfTask(agent);
    const how = next.kind === "heartbeat" && agent.heartbeat
      ? recurrenceSummary({ kind: "every", everyMinutes: agent.heartbeat.everyMinutes }, { inline: true })
      : cadence ? recurrenceSummary(cadence, { includeTime: false, inline: true }) : null;
    return { title: capital(formatWake(next.at, now)), how, hint: null };
  }
  const state = agentState(agent);
  if (state === "review") return { title: tr("agents.stateReview"), how: null, hint: null };
  if (state !== "active") {
    const title = tr(state === "tripped" ? "agents.stateTripped" : state === "draft" ? "agents.stateDraft" : "agents.statePaused");
    return { title, how: null, hint: state === "tripped" ? trippedLine(agent) : tr("agents.plan.pausedHint") };
  }
  const events = (agent.eventTriggers ?? []).map((trigger) => triggerSentence(trigger, nameOf, sources));
  const hint = heartbeatRests(agent) ? tr("agents.heartbeatResting")
    : events.length ? events.join(" · ")
      // The list of what it always looks after wakes nobody.
      : tr(agent.duties?.length ? "agents.plan.alwaysAsleep" : "agents.plan.noTimeHint");
  return { title: tr("agents.plan.noTime"), how: null, hint };
}
