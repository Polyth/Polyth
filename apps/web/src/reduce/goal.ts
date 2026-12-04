// reduceEvent family: goal/attached, goal/audit, goal/stopped, …
import type {
  SessionEvent,
} from "@polyth/contracts";
import type { ReduceContext } from "./context.ts";
import { str } from "./helpers.ts";
import type {
  GoalState,
  GoalVerdict,
  RenderModel,
} from "./types.ts";

export function reduceGoal(model: RenderModel, ev: SessionEvent, { d }: ReduceContext): RenderModel {
  switch (ev.type) {
    case "goal/attached": {
      model.goal = {
        objective: str(d, "objective") ?? "",
        status: "active",
        continuations: 0,
        maxContinuations: typeof d.maxContinuations === "number" ? d.maxContinuations : 12,
        tokensUsed: 0,
        budgetTokens: typeof d.budgetTokens === "number" ? d.budgetTokens : 0,
        stuckStreak: 0,
        updatedAt: ev.time,
      };
      break;
    }
    case "goal/audit": {
      if (model.goal) {
        const v = str(d, "verdict") as GoalVerdict | undefined;
        if (v) model.goal.lastVerdict = v;
        const note = str(d, "reason") ?? str(d, "note");
        if (note !== undefined) model.goal.lastReason = note;
        if (typeof d.continuations === "number") model.goal.continuations = d.continuations;
        if (typeof d.tokensUsed === "number") model.goal.tokensUsed = d.tokensUsed;
        if (Array.isArray(d.waitingFor)) model.goal.waitingFor = d.waitingFor.filter((id): id is string => typeof id === "string");
        if (typeof d.auditRevision === "string") model.goal.auditRevision = d.auditRevision;
        model.goal.updatedAt = ev.time;
      }
      break;
    }
    case "goal/stopped": {
      // Stop is a removal operation in the goal service. Clearing the client
      // projection keeps the durable event history while allowing a fresh
      // goal to be attached immediately.
      model.goal = null;
      break;
    }
    case "goal/completed":
    case "goal/stuck":
    case "goal/paused":
    case "goal/resumed": {
      if (model.goal) {
        const statusMap: Record<string, GoalState["status"]> = {
          "goal/completed": "completed",
          "goal/stuck": "stuck",
          "goal/paused": "paused",
          "goal/resumed": "active",
        };
        const s = statusMap[ev.type];
        if (s) model.goal.status = s;
        const reason = str(d, "lastReason");
        if (reason !== undefined) model.goal.lastReason = reason;
        model.goal.updatedAt = ev.time;
      }
      break;
    }
  }
  return model;
}
