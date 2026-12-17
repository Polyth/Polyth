import type { AgentCapabilityContributionRegistry, Disposable, JsonObject, RouteHandler } from "@polyth/contracts";
import {
  SESSION_START_STEPS,
  serverServiceKey,
  TURN_CONTEXT,
  type ServerPackage,
  type ServerPackageHost,
  type SessionStartStep,
} from "@polyth/plugins";
import { createPlansAgentTool, plansSkill } from "./agentTool.ts";
import { applyOps, PLANS_PACKAGE_ID, PLANS_START_STEP_ID, PlanError } from "./model.ts";
import { PLANS_REMOTE_ACCESS, plansRoutes } from "./routes.ts";
import { createPlanStore, type PlanStore } from "./store.ts";
import { plansContextContributor } from "./turnContext.ts";

const idOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= 128 ? value : undefined;

/** Link a new chat to a plan item. A missing plan or item never fails the start. */
export function plansStartStep(deps: {
  store: PlanStore;
  host: Pick<ServerPackageHost, "systemSpaceContext">;
  now?: () => number;
  log?: (message: string, cause?: unknown) => void;
}): SessionStartStep {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message, cause) => console.warn(`[polyth] ${message}`, cause ?? ""));
  return {
    validate(payload: JsonObject) {
      if (!idOf(payload.planId) || !idOf(payload.itemId)) {
        throw Object.assign(new Error("planId and itemId are required"), { code: "invalid-input" });
      }
    },
    async run(payload, ctx) {
      const planId = idOf(payload.planId);
      const itemId = idOf(payload.itemId);
      if (!planId || !itemId) return;
      // The Space comes from the chat's own projection, never from the payload.
      if (ctx.session.projectId !== ctx.projectId) return;
      const spaceId = ctx.session.spaceId;
      if (!spaceId) return;
      try {
        const space = deps.host.systemSpaceContext(spaceId);
        await deps.store.mutate(space, ctx.projectId, (plans) => {
          const index = plans.findIndex((plan) => plan.id === planId);
          const plan = plans[index];
          if (!plan || plan.projectId !== ctx.projectId) throw new PlanError("not-found", "plan not found");
          if (plan.sessionId !== null && plan.sessionId !== ctx.session.id) throw new PlanError("not-found", "plan not found");
          plans[index] = applyOps(plan, [{ op: "link", itemId, sessionId: ctx.session.id }], { actor: "user", now: now() }).plan;
        });
      } catch (cause) {
        log("plan item link skipped", cause);
      }
    },
  };
}

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const store = createPlanStore({ storage: (space) => host.spaceStorage(space) });
  const routes: RouteHandler = plansRoutes({ store, forSpace: (space) => host.forSpace(space) });
  let registrations: Disposable[] = [];

  return {
    remoteAccess: PLANS_REMOTE_ACCESS,
    routes,
    async onEnable() {
      if (registrations.length > 0) return;
      const next: Disposable[] = [];
      try {
        const capabilities = host.services.get(serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"));
        if (capabilities) {
          next.push(capabilities.register(PLANS_PACKAGE_ID, plansSkill));
          next.push(capabilities.register(PLANS_PACKAGE_ID, createPlansAgentTool({
            store,
            systemSpace: (spaceId) => host.systemSpaceContext(spaceId),
          })));
        }
        const turnContext = host.services.get(TURN_CONTEXT);
        if (turnContext) next.push(turnContext.register(plansContextContributor({ store })));
        const steps = host.services.get(SESSION_START_STEPS);
        if (steps) next.push(steps.register(PLANS_START_STEP_ID, plansStartStep({ store, host })));
      } catch (error) {
        for (const registration of next.toReversed()) await registration.dispose();
        throw error;
      }
      registrations = next;
    },
    async onDisable() {
      const current = registrations;
      registrations = [];
      for (const registration of current.toReversed()) await registration.dispose();
    },
  };
}
