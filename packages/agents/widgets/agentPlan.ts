// What stands on an agent's planner: its wakes of the coming days and what the
// day has already brought. DOM-free, so it is tested directly. Days are the
// reader's own calendar days; the cron runs come from the server, which counts
// them the way it fires them.
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { inActiveHours, minuteOfDay, nextActiveTime } from "../src/agentHeartbeat.ts";
import { agentState } from "./agentModel.ts";
import { isReport } from "./agentLive.ts";
import { cadenceOfTask } from "../src/plannerTask.ts";

export const PLAN_DAYS = 7;
/** More wakes than this in one day are told in one line: from, to and how many. */
const APART = 4;
const DAY_MINUTES = 24 * 60;
const MINUTE = 60_000;
/** A wake that is due now is still ahead until its run begins. */
const DUE = MINUTE;

export interface PlanDay { start: number; /** Exclusive. */ end: number }

/** The reader's calendar days from today on. */
export function planDays(now: number, count = PLAN_DAYS): PlanDay[] {
  const at = (offset: number): number => {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() + offset);
    return date.getTime();
  };
  return Array.from({ length: count }, (_, index) => ({ start: at(index), end: at(index + 1) }));
}

export interface PlanWake {
  id: string;
  agent: ScheduleTaskDto;
  kind: "schedule" | "heartbeat";
  at: number;
  /** Many wakes in one line: the last of them, or the end of the active hours. */
  until?: number;
  count: number;
}

const inDay = (at: number, day: PlanDay): boolean => at >= day.start && at < day.end;

/** The wakes of `every` on one day, without counting through the days before it. */
function everyOn(first: number, step: number, from: number, end: number): { first: number; last: number; count: number } | null {
  const at = first >= from ? first : first + Math.ceil((from - first) / step) * step;
  if (at >= end) return null;
  const count = Math.floor((end - 1 - at) / step) + 1;
  return { first: at, last: at + (count - 1) * step, count };
}

/** What wakes the agent on `day` from `now` on, in order. `runs`: its cron
 *  runs of the whole span, or null while they are not known. */
export function dayWakes(agent: ScheduleTaskDto, day: PlanDay, now: number, runs: readonly number[] | null): PlanWake[] {
  if (agentState(agent) !== "active") return [];
  const out: PlanWake[] = [];
  const from = Math.max(day.start, now - DUE);
  const cadence = agent.manualOnly ? null : cadenceOfTask(agent);
  const next = typeof agent.nextRunAt === "number" ? agent.nextRunAt : null;
  const one = (at: number): PlanWake => ({ id: `${agent.id}:${at}`, agent, kind: "schedule", at, count: 1 });
  const many = (at: number, until: number, count: number): PlanWake => ({ ...one(at), until, count });
  if (cadence && next !== null) {
    if (cadence.kind === "every") {
      const step = cadence.everyMinutes * MINUTE;
      const span = everyOn(next, step, from, day.end);
      if (span && span.count > APART) out.push(many(span.first, span.last, span.count));
      else if (span) for (let index = 0; index < span.count; index += 1) out.push(one(span.first + index * step));
    } else {
      // The next wake is the server's word even before the others are known.
      const times = [...new Set([next, ...(cadence.kind === "cron" ? runs ?? [] : [])])]
        .filter((at) => at >= from && inDay(at, day)).sort((a, b) => a - b);
      if (times.length > APART) out.push(many(times[0]!, times.at(-1)!, times.length));
      else out.push(...times.map(one));
    }
  }
  const beat = agent.heartbeat;
  const nextBeat = typeof agent.nextBeatAt === "number" ? agent.nextBeatAt : null;
  if (beat && nextBeat !== null) {
    let at = Math.max(from, nextBeat);
    // Active hours over midnight stand on one day twice.
    for (let guard = 0; guard < 3 && at < day.end; guard += 1) {
      at = nextActiveTime(at, beat);
      if (at >= day.end) break;
      const minute = minuteOfDay(at, beat.timeZone);
      const left = beat.activeFrom === undefined || beat.activeTo === undefined || !inActiveHours(minute, beat)
        ? Infinity
        : ((beat.activeTo % DAY_MINUTES) - minute + DAY_MINUTES) % DAY_MINUTES || DAY_MINUTES;
      // Only the next random beat is known: the ones after it are not drawn yet.
      if (beat.random) {
        out.push({ id: `${agent.id}:beat:${at}`, agent, kind: "heartbeat", at, count: 1 });
        break;
      }
      const until = Math.min(day.end, at + left * MINUTE);
      const count = Math.max(1, Math.ceil((until - at) / (beat.everyMinutes * MINUTE)));
      out.push({ id: `${agent.id}:beat:${at}`, agent, kind: "heartbeat", at, count, ...(count > 1 ? { until } : {}) });
      at = until;
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

export type PlanPast =
  | { kind: "run"; id: string; agent: ScheduleTaskDto; run: ScheduleRunDto; at: number }
  | { kind: "quiet"; id: string; agent: ScheduleTaskDto; at: number; count: number };

/** What the agent's own wakes brought on `day`: every report and failure, and
 *  one line for the checks that found nothing. An answer to the person's words
 *  is conversation, not a planned task. */
export function dayPast(agent: ScheduleTaskDto, day: PlanDay): PlanPast[] {
  const runs = (agent.history ?? []).filter((run) => run.status !== "running" && run.status !== "skipped"
    && !run.input && !run.messages?.length && inDay(run.finishedAt ?? run.startedAt, day));
  const told = runs.filter((run) => isReport(run));
  const quiet = runs.filter((run) => !isReport(run));
  const past: PlanPast[] = told.map((run) => ({ kind: "run", id: run.runId, agent, run, at: run.finishedAt ?? run.startedAt }));
  if (quiet.length) {
    past.push({ kind: "quiet", id: `${agent.id}:quiet`, agent, count: quiet.length, at: Math.max(...quiet.map((run) => run.finishedAt ?? run.startedAt)) });
  }
  return past.sort((a, b) => a.at - b.at);
}

/** How much of the wait for the next wake has passed, 0 to 1. */
export function waited(agent: ScheduleTaskDto, next: number, now: number): number {
  const from = Math.max(agent.lastRunAt ?? 0, agent.lastBeatAt ?? 0) || agent.updatedAt;
  if (next <= now) return 1;
  return from >= next ? 0 : Math.min(1, Math.max(0, (now - from) / (next - from)));
}

export function firstSentence(text: string): string {
  const first = text.split(/\n+/).map((line) => line.trim()).find(Boolean) ?? "";
  return (first.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? first).replace(/\.$/, "");
}

/** What the agent does, in one sentence. */
export const planTask = (agent: ScheduleTaskDto): string => firstSentence(agent.description?.trim() || agent.prompt);
