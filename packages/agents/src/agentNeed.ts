// What a random heartbeat's agent looks after, asked of Judgment once per
// charter, checklist and duties ("agents.pulse-need"). The answer only moves
// the pace of its check-ins inside `QUIET_STRETCH`; without a clear one the
// default pace holds. Neither the charter nor the answer is logged.
import { choice, noul, type ChoiceAnswer, type NoulAnswer } from "@polyth/judgment";
import type { JudgmentServerContext, JudgmentService, JudgmentUseDescriptor } from "@polyth/judgment/server";
import { beatNeedText, type BeatNeed, type BeatUrgency } from "./agentHeartbeat.ts";
import type { ScheduleTask } from "./index.ts";

export const PULSE_NEED_USE_ID = "agents.pulse-need";
const PULSE_NEED_SCOPE = "agents.pulse-need.v1";

export const PULSE_NEED_USE: JudgmentUseDescriptor = {
  id: PULSE_NEED_USE_ID,
  packageId: "agents",
  title: "Pace of agent check-ins",
  description: "Once per version of an agent's instructions, asks whether an agent that checks in at random times has something to look after on its own, and how soon you must learn of it.",
  effect: "Urgent things are checked at the set pace even while nothing happens, relaxed ones less often, and an agent with nothing to look after rests. Without an answer the usual pace holds.",
  scope: PULSE_NEED_SCOPE,
  evidence: "long",
  defaultEnabled: false,
  order: 60,
  params: [],
};

const QUESTIONS = {
  watches: noul(
    "Between conversations, does this agent have something to look after on its own (something to check, watch, remind of or follow up) without being asked each time?",
  ),
  urgency: choice("How soon must the person learn of what this agent looks after?", {
    urgent: "Within about an hour: alerts, outages, incoming messages, deadlines today.",
    normal: "The same day.",
    relaxed: "Within a few days is fine.",
  }),
};

/** Only a confident "no" lets an agent rest, and only a confident answer
 *  moves its pace; anything else keeps the default. */
export function needFromAnswers(answers: {
  watches: Pick<NoulAnswer, "probability" | "confidence">;
  urgency: Pick<ChoiceAnswer<BeatUrgency>, "value" | "confidence">;
}): Omit<BeatNeed, "key"> {
  const { watches, urgency } = answers;
  return {
    watches: !(watches.probability <= 0.25 && watches.confidence >= 0.7),
    urgency: urgency.confidence >= 0.6 && (urgency.value === "urgent" || urgency.value === "relaxed") ? urgency.value : "normal",
  };
}

/** Asks Judgment; undefined when it is off, absent or gave no answer. What it
 *  throws is the caller's to swallow: it waits longer after an error. */
export async function assessNeed(
  task: ScheduleTask,
  service: JudgmentService | undefined,
  contextOf: (task: ScheduleTask) => Promise<JudgmentServerContext | undefined>,
): Promise<Omit<BeatNeed, "key"> | undefined> {
  if (!service) return undefined;
  const context = await contextOf(task);
  if (!context || !(await service.resolveUse(context, PULSE_NEED_USE_ID)).enabled) return undefined;
  const run = await service.createRun(context);
  try {
    const result = await run.judge({
      scope: PULSE_NEED_SCOPE,
      state: beatNeedText(task),
      questions: QUESTIONS,
      metadata: { projectId: context.projectId, agentId: task.id },
    });
    return result.ok ? needFromAnswers(result.answers) : undefined;
  } finally {
    run.dispose();
  }
}
