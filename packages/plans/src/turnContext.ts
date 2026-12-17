// Per-turn hint for the agent: the plan item this chat was started from, or
// the open plans this chat can see. Plan text is data: `<` and `>` are
// neutralised so it can never close the block.
import type { TurnContextContributor } from "@polyth/plugins";
import { PLANS_TOOL_NAME, planSummaryLine, type Plan, type PlanItem } from "./model.ts";
import { visibleToChat, type PlanStore } from "./store.ts";

export const PLANS_CONTEXT_MAX = 600;
const MAX_LISTED = 3;

const clean = (value: string, max: number): string =>
  value.replace(/[\r\n]+/gu, " ").replace(/</gu, "‹").replace(/>/gu, "›").trim().slice(0, max);

const findLinked = (items: readonly PlanItem[], sessionId: string, parent: PlanItem | null): { item: PlanItem; parent: PlanItem | null } | null => {
  for (const item of items) {
    if (item.chats?.includes(sessionId) && !item.removed) return { item, parent };
    const inner = findLinked(item.children, sessionId, item);
    if (inner) return inner;
  }
  return null;
};

export function plansContextBlock(plans: readonly Plan[], sessionId: string): string {
  const open = visibleToChat(plans, sessionId).filter((plan) => plan.status === "open");
  if (open.length === 0) return "";
  for (const plan of open) {
    const linked = findLinked(plan.items, sessionId, null);
    if (!linked) continue;
    const stage = linked.parent ? ` (under "${clean(linked.parent.text, 80)}")` : "";
    const body = `This chat was started from item ${linked.item.id} "${clean(linked.item.text, 160)}"${stage} of plan "${clean(plan.title, 80)}" (id ${plan.id}). Check it with ${PLANS_TOOL_NAME} when it is finished.`;
    return `<polyth-plans>\n${body}\n</polyth-plans>`;
  }
  const ranked = [
    ...open.filter((plan) => plan.sessionId === sessionId),
    ...open.filter((plan) => plan.sessionId === null).toSorted((a, b) => b.updatedAt - a.updatedAt),
  ].slice(0, MAX_LISTED);
  const open_ = "<polyth-plans>\n";
  const close = `\nRead or change with ${PLANS_TOOL_NAME}.\n</polyth-plans>`;
  let lines = "";
  for (const plan of ranked) {
    const line = clean(planSummaryLine(plan), 240);
    if (open_.length + lines.length + line.length + 1 + close.length > PLANS_CONTEXT_MAX) break;
    lines += `${lines ? "\n" : ""}${line}`;
  }
  return lines ? `${open_}${lines}${close}` : "";
}

export function plansContextContributor(deps: { store: PlanStore }): TurnContextContributor {
  return async ({ space, sessionId, projectId }) => {
    try {
      const { plans } = await deps.store.read(space, projectId);
      return plansContextBlock(plans, sessionId);
    } catch {
      // Unreadable plans must never block a turn.
      return "";
    }
  };
}
