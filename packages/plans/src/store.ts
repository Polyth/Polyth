// Per-Space, per-project plan storage: one JSON file per project under the
// package's own Space directory. Node-only (widgets never import this file).
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SpaceContext, SpaceStorage } from "@polyth/contracts";
import { PLAN_HISTORY_MAX, PLANS_PACKAGE_ID, PlanError, type Plan } from "./model.ts";

export interface ProjectPlans {
  revision: number;
  plans: Plan[];
}

/** The stored file is unreadable or the disk failed. Never a client mistake. */
export class PlansUnavailableError extends Error {
  readonly code = "unavailable";
}

export interface PlanStore {
  /** Current content. The result is shared: callers must not mutate it. */
  read(space: SpaceContext, projectId: string): Promise<ProjectPlans>;
  /**
   * Serialized read-modify-write. `change` receives a private copy of the plans
   * and may mutate it; a throw writes nothing. Every successful change bumps
   * the file revision.
   */
  mutate<T>(
    space: SpaceContext,
    projectId: string,
    change: (plans: Plan[]) => T | Promise<T>,
  ): Promise<{ value: T; revision: number; plans: readonly Plan[] }>;
}

export const newPlanId = (): string => {
  const bytes = randomBytes(10);
  let id = "plan_";
  for (const byte of bytes) id += (byte % 36).toString(36);
  return id;
};

export function assertSafeProjectId(projectId: unknown): asserts projectId is string {
  if (
    typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128
    || projectId === "." || projectId === ".." || /[\\/\0]/u.test(projectId) || projectId.includes("..")
  ) {
    throw new PlanError("invalid-input", "invalid project id");
  }
}

/** Keep the newest closed plans; open plans are never dropped. */
export function trimHistory(plans: Plan[]): Plan[] {
  const closed = plans.filter((plan) => plan.status === "closed");
  if (closed.length <= PLAN_HISTORY_MAX) return plans;
  const closedAt = (plan: Plan): number => plan.closedAt ?? plan.updatedAt;
  const drop = new Set(
    closed.toSorted((a, b) => closedAt(a) - closedAt(b)).slice(0, closed.length - PLAN_HISTORY_MAX).map((plan) => plan.id),
  );
  return plans.filter((plan) => !drop.has(plan.id));
}

/** Plans a chat may see: the project's plans and that chat's own. */
export const visibleToChat = (plans: readonly Plan[], sessionId: string | undefined): Plan[] =>
  plans.filter((plan) => plan.sessionId === null || (sessionId !== undefined && plan.sessionId === sessionId));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function createPlanStore(deps: {
  storage(space: SpaceContext): SpaceStorage;
  log?: (message: string, cause?: unknown) => void;
}): PlanStore {
  const log = deps.log ?? ((message, cause) => console.error(`[polyth] ${message}`, cause ?? ""));
  const chains = new Map<string, Promise<unknown>>();
  const cache = new Map<string, { stamp: string; data: ProjectPlans }>();

  const fileOf = (space: SpaceContext, projectId: string): { dir: string; file: string; key: string } => {
    assertSafeProjectId(projectId);
    const dir = join(deps.storage(space).packageDir(PLANS_PACKAGE_ID), "projects");
    return { dir, file: join(dir, `${projectId}.json`), key: `${space.spaceId}\0${projectId}` };
  };

  const load = async (file: string, key: string): Promise<ProjectPlans> => {
    let info;
    try {
      info = await stat(file);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { revision: 0, plans: [] };
      log("plans file unreadable", cause);
      throw new PlansUnavailableError("plans are unavailable");
    }
    const stamp = `${info.mtimeMs}:${info.size}`;
    const hit = cache.get(key);
    if (hit?.stamp === stamp) return hit.data;
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!isRecord(parsed) || !Number.isSafeInteger(parsed.revision) || !Array.isArray(parsed.plans)) {
        throw new Error("unexpected shape");
      }
      const data: ProjectPlans = { revision: parsed.revision as number, plans: parsed.plans as Plan[] };
      cache.set(key, { stamp, data });
      return data;
    } catch (cause) {
      // Never overwrite: the person may be able to recover this file by hand.
      log("plans file corrupt", cause);
      throw new PlansUnavailableError("plans are unavailable");
    }
  };

  const enqueue = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const result = (chains.get(key) ?? Promise.resolve()).then(work);
    const settled = result.then(() => undefined, () => undefined);
    chains.set(key, settled);
    void settled.then(() => { if (chains.get(key) === settled) chains.delete(key); });
    return result;
  };

  return {
    async read(space, projectId) {
      const { file, key } = fileOf(space, projectId);
      return load(file, key);
    },
    async mutate(space, projectId, change) {
      const { dir, file, key } = fileOf(space, projectId);
      return enqueue(key, async () => {
        const current = await load(file, key);
        const draft = structuredClone(current.plans);
        const value = await change(draft);
        const data: ProjectPlans = { revision: current.revision + 1, plans: trimHistory(draft) };
        const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
        try {
          await mkdir(dir, { recursive: true });
          await writeFile(tmp, `${JSON.stringify(data)}\n`, "utf8");
          await rename(tmp, file);
        } catch (cause) {
          await rm(tmp, { force: true }).catch(() => undefined);
          log("plans write failed", cause);
          throw new PlansUnavailableError("plans are unavailable");
        }
        cache.delete(key);
        return { value, revision: data.revision, plans: data.plans };
      });
    },
  };
}
