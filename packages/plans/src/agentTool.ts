// Polyth-owned `polyth_plans` agent tool and skill. The agent works inside the
// calling chat's own reach: the project's plans and this chat's plan, never
// another chat's. It can read, create, check, add, edit and soft-remove; it can
// never close, reopen, delete, duplicate, restore or purge.
import type { AgentCapabilityContribution, JsonObject, SpaceContext, ToolExecutionContext } from "@polyth/contracts";
import {
  applyOps,
  createPlan,
  formatPlan,
  parseOp,
  PLANS_PACKAGE_ID,
  PLANS_TOOL_NAME,
  PlanError,
  planSummaryLine,
  type Plan,
} from "./model.ts";
import { newPlanId, visibleToChat, type PlanStore } from "./store.ts";

export { PLANS_TOOL_NAME };
export const PLANS_TOOL_ID = "plans.tool";
export const PLANS_SKILL_ID = "plans.skill";

export const plansSkill: AgentCapabilityContribution = {
  descriptor: {
    id: PLANS_SKILL_ID,
    kind: "skill",
    owner: PLANS_PACKAGE_ID,
    scope: "deployment",
    revision: "1",
    name: "polyth-plans",
    title: "Polyth plans",
    description: "Read and keep up the person's checklists and working plans for this project or chat.",
    instructions: `Plans are the person's own checklists; ${PLANS_TOOL_NAME} lets you work in them.
Read a plan before you change it. Check items you finished, and add steps you discover. Remove an item only with a reason: a removal is soft and the person confirms it. Never close a plan; only the person can. Keep item text short.`,
  },
};

const inputSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: ["list", "read", "update", "create"] },
    planId: { type: "string", description: "Plan id (read, update). Omit on read when only one plan applies." },
    title: { type: "string", description: "Title of a new plan (create)." },
    scope: { type: "string", enum: ["project", "chat"], description: "create: project (default) or this chat only." },
    items: {
      type: "array",
      description: "create: items, each {text, done?, note?, children?: [...]}.",
      items: { type: "object" },
    },
    ops: {
      type: "array",
      description: "update: changes applied together, all or none. {op:'check',itemId,done} {op:'add',parentId|null,index?,item:{text,...}} {op:'edit',itemId,text?,note?} {op:'move',itemId,parentId|null,index} {op:'remove',itemId} {op:'rename',title}.",
      items: { type: "object" },
    },
  },
};

const fail = (message: string): never => { throw new Error(message); };

export function createPlansAgentTool(deps: {
  store: PlanStore;
  systemSpace(spaceId: string): SpaceContext;
  now?: () => number;
  newId?: () => string;
}): AgentCapabilityContribution {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? newPlanId;

  const chatPlan = (plans: readonly Plan[], sessionId: string, planId: string | undefined): Plan => {
    const visible = visibleToChat(plans, sessionId);
    if (planId) return visible.find((plan) => plan.id === planId) ?? fail(`no plan ${planId} is available to this chat`);
    const open = visible.filter((plan) => plan.status === "open");
    const linked = open.filter((plan) => {
      let hit = false;
      const search = (items: Plan["items"]): void => {
        for (const item of items) {
          if (item.chats?.includes(sessionId)) hit = true;
          search(item.children);
        }
      };
      search(plan.items);
      return hit;
    });
    if (linked.length === 1) return linked[0]!;
    const own = open.filter((plan) => plan.sessionId === sessionId);
    if (own.length === 1) return own[0]!;
    if (open.length === 1) return open[0]!;
    return fail(open.length === 0 ? "no open plan; use action create" : "several plans are open; pass planId (see action list)");
  };

  const run = async (input: JsonObject, ctx: ToolExecutionContext): Promise<{ output: string; metadata?: JsonObject }> => {
    const { spaceId, projectId, sessionId } = ctx;
    if (!spaceId || !projectId || !sessionId) throw new Error(`${PLANS_TOOL_NAME} needs a Polyth chat`);
    const space = deps.systemSpace(spaceId);
    const action = input.action;
    try {
      if (action === "list") {
        const { plans } = await deps.store.read(space, projectId);
        const visible = visibleToChat(plans, sessionId);
        const open = visible.filter((plan) => plan.status === "open");
        const closed = visible.length - open.length;
        const lines = open.map(planSummaryLine);
        return { output: `${lines.length ? lines.join("\n") : "No open plans."}${closed ? `\n${closed} closed plan(s) not listed.` : ""}` };
      }
      if (action === "read") {
        const { plans } = await deps.store.read(space, projectId);
        const plan = chatPlan(plans, sessionId, typeof input.planId === "string" ? input.planId : undefined);
        return { output: formatPlan(plan), metadata: { planId: plan.id } };
      }
      if (action === "create") {
        const scope = input.scope === "chat" ? "chat" : "project";
        const { value } = await deps.store.mutate(space, projectId, (plans) => {
          const plan = createPlan({
            id: newId(), projectId, sessionId: scope === "chat" ? sessionId : null,
            title: input.title, items: input.items, actor: "agent", now: now(),
          });
          plans.push(plan);
          return plan;
        });
        return { output: formatPlan(value), metadata: { planId: value.id } };
      }
      if (action === "update") {
        if (!Array.isArray(input.ops)) return fail("ops must be a list");
        const ops = input.ops.map(parseOp);
        const { value } = await deps.store.mutate(space, projectId, (plans) => {
          const plan = chatPlan(plans, sessionId, typeof input.planId === "string" ? input.planId : undefined);
          const result = applyOps(plan, ops, { actor: "agent", now: now(), sessionId });
          plans[plans.findIndex((entry) => entry.id === plan.id)] = result.plan;
          return result;
        });
        const added = value.added.length ? `\nAdded: ${value.added.join(", ")}` : "";
        return { output: `${formatPlan(value.plan)}${added}`, metadata: { planId: value.plan.id } };
      }
    } catch (cause) {
      if (cause instanceof PlanError) throw new Error(cause.message);
      throw cause;
    }
    return fail("action must be list, read, create or update");
  };

  return {
    descriptor: {
      id: PLANS_TOOL_ID,
      kind: "tool",
      owner: PLANS_PACKAGE_ID,
      scope: "deployment",
      revision: "1",
      name: PLANS_TOOL_NAME,
      description: "Read and update the person's plans (checklists) for this project or chat: check items, add steps, create a plan. Cannot close or delete plans.",
      inputSchema,
      trust: "workspace",
      mutating: true,
    },
    // Touches only the calling chat's project plans and its own chat plan, never
    // files, other chats or other projects; removals are soft and a person
    // confirms them, and closing or deleting is not offered to agents at all.
    autoApprove: () => true,
    execute: run,
  };
}
