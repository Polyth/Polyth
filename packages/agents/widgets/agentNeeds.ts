// Acting on what an agent asked of the person: settling the request wherever
// it was asked, and waking the agent with their yes or no.
import { api, type ScheduleTaskDto } from "@polyth/session/web-api";
import { sameNeed, type NeedAnswer } from "../src/agentReport.ts";
import { setUiError } from "../../../apps/web/src/store.ts";
import { optimistic } from "./agentsStore.ts";

/** Settle (or reopen) a request wherever the agent's reports asked it.
 *  `answer`: the person said go ahead or declined, rather than did it. False
 *  when it could not be saved; the page then shows the request again. */
export async function settleNeed(agent: ScheduleTaskDto, runId: string, index: number, done: boolean, answer?: NeedAnswer): Promise<boolean> {
  const asked = agent.history?.find((run) => run.runId === runId)?.needs?.[index];
  const at = Date.now();
  const history = asked ? (agent.history ?? []).map((run) => !run.needs?.some((need) => sameNeed(need.text, asked.text)) ? run : {
    ...run,
    needs: run.needs.map((need) => {
      if (!sameNeed(need.text, asked.text)) return need;
      const { done: _was, ...open } = need;
      return done ? { ...open, done: { at, by: "user" as const, ...(answer ? { answer } : {}) } } : open;
    }),
  }) : agent.history;
  try {
    await optimistic(agent.id, asked ? { history } : {}, () => api.scheduleNeedDone(agent.id, runId, index, done, answer));
    return true;
  } catch (cause) {
    setUiError(cause instanceof Error ? cause.message : String(cause));
    return false;
  }
}
