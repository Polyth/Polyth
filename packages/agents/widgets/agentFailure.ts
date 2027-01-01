// Why a run did not finish, in the reader's words, and what waits for the
// person on an agent's page. DOM-free so it is tested directly.
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { waitingNeeds, type OpenNeed } from "../src/agentReport.ts";
import { failureDetail as detailOf, failureTitle as titleOf, plainError, runCause } from "../src/runFailure.ts";
import { agentState } from "./agentModel.ts";

/** It brought no answer: failed, stopped, or nobody knows how it ended. */
export const endedBadly = (run: Pick<ScheduleRunDto, "status" | "stopped">): boolean =>
  run.status === "failed" || run.status === "unknown" || !!run.stopped;

export { plainError, runCause };
export const failureTitle = (run: ScheduleRunDto): string => titleOf(run, tr);
export const failureDetail = (run: ScheduleRunDto): string => detailOf(run, tr);

export type AttentionItem =
  /** The agent stopped waking: its failure streak, or its daily limit. */
  | { kind: "stopped"; key: string; reason: "failures" | "budget"; count: number; last?: ScheduleRunDto; detail?: string }
  /** The newest run could not use its model: a sign-in, a quota, the model. */
  | { kind: "route"; key: string; run: ScheduleRunDto; detail: string }
  /** The newest run stopped on a request nobody answered. */
  | { kind: "approval"; key: string; run: ScheduleRunDto }
  /** What a report asked of the person, and they have not answered. */
  | { kind: "need"; key: string; need: OpenNeed };

/** Everything on an agent's page that waits for the person, most urgent
 *  first: why it no longer wakes, what stopped its newest run that only they
 *  can clear, then what its reports asked of them. Requests that wait inside
 *  a run in progress (approvals, questions) are answered at the composer and
 *  are not listed here. */
export function agentAttention(task: ScheduleTaskDto, now = Date.now()): AttentionItem[] {
  const items: AttentionItem[] = [];
  const history = task.history ?? [];
  const finished = history.filter((run) => run.status !== "running" && run.status !== "skipped");
  const last = finished[0];
  if (agentState(task) === "tripped" && task.tripped) {
    const lastFailed = finished.find((run) => run.status === "failed" && !run.stopped);
    items.push({
      kind: "stopped",
      key: `stopped-${task.tripped.at}`,
      reason: task.tripped.reason,
      count: task.pauseAfterFailures ?? 0,
      ...(task.tripped.reason === "failures" && lastFailed ? { last: lastFailed } : {}),
      ...(task.tripped.reason === "budget" ? { detail: task.tripped.message } : {}),
    });
  }
  // Only the newest run speaks for the agent's state: a later one that
  // finished has cleared whatever stopped the earlier.
  const running = history.some((run) => run.status === "running");
  if (last && !running) {
    const cause = runCause(last);
    if (cause === "route") items.push({ kind: "route", key: `route-${last.runId}`, run: last, detail: plainError(last.error) });
    else if (cause === "approval") items.push({ kind: "approval", key: `approval-${last.runId}`, run: last });
  }
  for (const need of waitingNeeds(task, now)) items.push({ kind: "need", key: `need-${need.runId}-${need.index}`, need });
  return items;
}
