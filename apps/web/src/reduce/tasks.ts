// reduceEvent family: task/snapshot, subagent/snapshot
import type {
  SessionEvent,
} from "@polyth/contracts";
import type { ReduceContext } from "./context.ts";
import { str, num } from "./helpers.ts";
import type {
  SubagentState,
  TaskActivityMsg,
  TaskListState,
  RenderModel,
} from "./types.ts";

export function reduceTasks(model: RenderModel, ev: SessionEvent, { d }: ReduceContext): RenderModel {
  switch (ev.type) {
    case "task/snapshot": {
      const revision = num(d, "revision") ?? 0;
      // Snapshots are full state: apply only monotonically increasing revisions
      // so out-of-order delivery can never regress the projection.
      if (model.tasks && revision <= model.tasks.revision) break;
      const items = Array.isArray(d.items) ? (d.items as TaskListState["items"]) : [];
      const listId = str(d, "listId") ?? "todo";
      const previous = new Map(model.tasks?.items.map((item) => [item.id, item]));
      for (const item of items) {
        const old = previous.get(item.id);
        let action: TaskActivityMsg["action"] | null = null;
        if (!old || old.status !== item.status) {
          if (item.status === "active") action = "started";
          else if (item.status === "done") action = "completed";
          else if (item.status === "failed") action = "failed";
          else if (!old) action = "created";
        }
        if (action) {
          model.messages.push({
            kind: "task",
            id: `task-${listId}-${revision}-${item.id}-${action}`,
            eventSeq: ev.seq,
            taskId: item.id,
            text: item.text,
            action,
            time: ev.time,
          });
        }
      }
      model.tasks = { listId, revision, items };
      break;
    }
    case "subagent/snapshot": {
      const revision = num(d, "revision") ?? 0;
      if (model.subagents && revision <= model.subagents.revision) break;
      const agents = Array.isArray(d.agents) ? (d.agents as SubagentState["agents"]) : [];
      model.subagents = { revision, agents };
      break;
    }
  }
  return model;
}
