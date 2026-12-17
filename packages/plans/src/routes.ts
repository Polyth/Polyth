// HTTP surface of Plans, mounted under /api/plans. The Space and the person
// come only from `rc.space`. A project the Space cannot see answers exactly
// like a project that does not exist, so ids never leak existence.
import type { RemoteAccessPolicy, RouteHandler, SpaceContext } from "@polyth/contracts";
import { REMOTE_CAPABILITY } from "@polyth/contracts";
import type { ServerPackageHost } from "@polyth/plugins";
import {
  applyOps,
  createPlan,
  duplicatePlan,
  parseOp,
  PLANS_API,
  PLANS_PACKAGE_ID,
  PlanError,
  type Plan,
  type PlanOp,
  type PlansSnapshot,
} from "./model.ts";
import { assertSafeProjectId, newPlanId, visibleToChat, type PlanStore } from "./store.ts";

export const PLANS_BODY_MAX = 512 * 1024;

// Plans are a per-project feature of ordinary chats (like chat markers), so a
// paired device reaches them exactly as far as its session grants reach: read
// for GET, control for every change. Plan ids are `plan_<base36>`, so every
// path matches the literal remote path grammar and no segment is free text.
export const PLANS_REMOTE_ACCESS: RemoteAccessPolicy = {
  routeScopes: [PLANS_PACKAGE_ID],
  http: [
    { methods: ["GET"], path: PLANS_API, capability: REMOTE_CAPABILITY.coreSessionsRead, mutation: false },
    { methods: ["POST"], path: PLANS_API, capability: REMOTE_CAPABILITY.coreSessionsControl, mutation: true, maxBodyBytes: PLANS_BODY_MAX },
    { methods: ["POST"], path: `${PLANS_API}/link`, capability: REMOTE_CAPABILITY.coreSessionsControl, mutation: true, maxBodyBytes: PLANS_BODY_MAX },
    ...["ops", "close", "reopen", "to-project", "duplicate"].map((action) => ({
      methods: ["POST"] as const,
      path: `${PLANS_API}/:planId/${action}`,
      capability: REMOTE_CAPABILITY.coreSessionsControl,
      mutation: true,
      maxBodyBytes: PLANS_BODY_MAX,
    })),
    { methods: ["DELETE"], path: `${PLANS_API}/:planId`, capability: REMOTE_CAPABILITY.coreSessionsControl, mutation: true },
  ],
};

const STATUS: Record<PlanError["code"], number> = {
  "invalid-input": 400,
  "not-found": 404,
  forbidden: 403,
  conflict: 409,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const notFound = (what = "project"): PlanError => new PlanError("not-found", `${what} not found`);
const PLAN_ID = /^[A-Za-z0-9_-]{1,64}$/u;

export function plansRoutes(deps: {
  store: PlanStore;
  forSpace: ServerPackageHost["forSpace"];
  now?: () => number;
  newId?: () => string;
  log?: (message: string, cause?: unknown) => void;
}): RouteHandler {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? newPlanId;
  const log = deps.log ?? ((message, cause) => console.error(`[polyth] ${message}`, cause ?? ""));

  return async (rc) => {
    const { path, method, url, json } = rc;
    if (path !== PLANS_API && !path.startsWith(`${PLANS_API}/`)) return false;
    const rest = path === PLANS_API ? [] : path.slice(PLANS_API.length + 1).split("/");
    const planId = rest[0];
    const action = rest[1];
    const space: SpaceContext = rc.space;

    const matched =
      (rest.length === 0 && (method === "GET" || method === "POST"))
      || (rest.length === 1 && planId === "link" && method === "POST")
      || (rest.length === 1 && planId !== "link" && method === "DELETE")
      || (rest.length === 2 && method === "POST" && ["ops", "close", "reopen", "to-project", "duplicate"].includes(action ?? ""));
    if (!matched) return false;

    try {
      const scoped = deps.forSpace(space);
      const requireProject = async (projectId: unknown): Promise<string> => {
        if (typeof projectId !== "string") throw new PlanError("invalid-input", "projectId is required");
        try { assertSafeProjectId(projectId); } catch { throw notFound(); }
        const project = await scoped.projects.get(projectId).catch(() => undefined);
        if (!project) throw notFound();
        return projectId;
      };
      // The session service enforces the caller's own visibility (private
      // chats of other people answer not-found), so a hit here is a chat this
      // person may view. It must also belong to the plan's project.
      const requireSession = async (sessionId: unknown, projectId: string): Promise<string> => {
        if (typeof sessionId !== "string" || sessionId.length === 0) throw new PlanError("invalid-input", "sessionId must be text");
        const session = await scoped.sessions.snapshot(sessionId).catch(() => undefined);
        if (!session || session.projectId !== projectId) throw notFound("chat");
        return sessionId;
      };
      /** The plan, if it exists in this project and its chat (if any) is visible. */
      const requirePlan = async (plans: readonly Plan[], id: string | undefined, projectId: string): Promise<Plan> => {
        const plan = id !== undefined && PLAN_ID.test(id) ? plans.find((entry) => entry.id === id) : undefined;
        if (!plan || plan.projectId !== projectId) throw notFound("plan");
        if (plan.sessionId !== null) await requireSession(plan.sessionId, projectId).catch(() => { throw notFound("plan"); });
        return plan;
      };
      const readBody = async (): Promise<Record<string, unknown>> => {
        const length = Number(rc.req.headers["content-length"]);
        if (Number.isFinite(length) && length > PLANS_BODY_MAX) {
          throw Object.assign(new Error("request too large"), { status: 413 });
        }
        const input = await rc.body();
        return isRecord(input) ? input : {};
      };
      const replace = (plans: Plan[], next: Plan): void => {
        const index = plans.findIndex((plan) => plan.id === next.id);
        plans[index] = next;
      };

      if (rest.length === 0 && method === "GET") {
        const projectId = await requireProject(url.searchParams.get("projectId"));
        const sessionParam = url.searchParams.get("sessionId");
        const sessionId = sessionParam ? await requireSession(sessionParam, projectId) : undefined;
        const stored = await deps.store.read(space, projectId);
        const since = url.searchParams.get("since");
        if (since !== null && since !== "" && Number(since) === stored.revision) {
          json(200, { projectId, revision: stored.revision, unchanged: true });
          return true;
        }
        const snapshot: PlansSnapshot = { projectId, revision: stored.revision, plans: visibleToChat(stored.plans, sessionId) };
        json(200, snapshot);
        return true;
      }

      if (rest.length === 0 && method === "POST") {
        const input = await readBody();
        const projectId = await requireProject(input.projectId);
        const sessionId = input.sessionId === undefined || input.sessionId === null ? null : await requireSession(input.sessionId, projectId);
        const { value } = await deps.store.mutate(space, projectId, (plans) => {
          const plan = createPlan({
            id: newId(), projectId, sessionId, title: input.title, items: input.items, actor: "user", now: now(),
          });
          plans.push(plan);
          return plan;
        });
        json(200, value);
        return true;
      }

      if (planId === "link") {
        const input = await readBody();
        const projectId = await requireProject(input.projectId);
        await requireSession(input.sessionId, projectId);
        const { value } = await deps.store.mutate(space, projectId, async (plans) => {
          const plan = await requirePlan(plans, typeof input.planId === "string" ? input.planId : undefined, projectId);
          const op = parseOp({ op: "link", itemId: input.itemId, sessionId: input.sessionId });
          const { plan: next } = applyOps(plan, [op], { actor: "user", now: now() });
          replace(plans, next);
          return next;
        });
        json(200, { plan: value });
        return true;
      }

      if (rest.length === 1 && method === "DELETE") {
        const projectId = await requireProject(url.searchParams.get("projectId"));
        await deps.store.mutate(space, projectId, async (plans) => {
          const plan = await requirePlan(plans, planId, projectId);
          plans.splice(plans.indexOf(plan), 1);
        });
        json(200, { deleted: true });
        return true;
      }

      // POST /api/plans/:planId/<action>
      const input = await readBody();
      const projectId = await requireProject(input.projectId);
      if (action === "duplicate" && input.sessionId !== undefined && input.sessionId !== null) {
        await requireSession(input.sessionId, projectId);
      }
      const { value } = await deps.store.mutate(space, projectId, async (plans) => {
        const plan = await requirePlan(plans, planId, projectId);
        const at = now();
        switch (action) {
          case "ops": {
            if (!Array.isArray(input.ops)) throw new PlanError("invalid-input", "ops must be a list");
            const ops: PlanOp[] = input.ops.map(parseOp);
            const result = applyOps(plan, ops, { actor: "user", now: at });
            replace(plans, result.plan);
            return { plan: result.plan, added: result.added };
          }
          case "close": {
            if (plan.status === "closed") throw new PlanError("conflict", "this plan is already closed");
            const next: Plan = { ...plan, status: "closed", closedAt: at, updatedAt: at, revision: plan.revision + 1 };
            replace(plans, next);
            return next;
          }
          case "reopen": {
            if (plan.status === "open") throw new PlanError("conflict", "this plan is already open");
            const { closedAt: _closedAt, ...open } = plan;
            const next: Plan = { ...open, status: "open", updatedAt: at, revision: plan.revision + 1 };
            replace(plans, next);
            return next;
          }
          case "to-project": {
            const next: Plan = { ...plan, sessionId: null, updatedAt: at, revision: plan.revision + 1 };
            replace(plans, next);
            return next;
          }
          default: {
            const title = typeof input.title === "string" && input.title.trim() ? input.title : plan.title;
            const sessionId = typeof input.sessionId === "string" ? input.sessionId : null;
            const copy = duplicatePlan(plan, newId(), title, at, sessionId);
            plans.push(copy);
            return copy;
          }
        }
      });
      json(200, value);
      return true;
    } catch (cause) {
      if (cause instanceof PlanError) {
        json(STATUS[cause.code], { error: cause.code, message: cause.message });
      } else if ((cause as { status?: unknown })?.status === 413) {
        json(413, { error: "too-large", message: "request too large" });
      } else {
        log("plans request failed", cause);
        json(503, { error: "unavailable", message: "Plans are unavailable" });
      }
      return true;
    }
  };
}
