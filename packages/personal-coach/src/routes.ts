import type {
  RouteHandler,
  SpaceContext,
} from "@polyth/contracts";
import { coachProjectIdOf } from "./projectScope.ts";
import type {
  CoachCommitmentStatus,
  CoachGoalStatus,
  CoachInitiative,
  CoachRoutineCadence,
  CoachRhythm,
  CoachRoutineStatus,
  CoachStore,
  CoachTone,
} from "./index.ts";
import { outreachCards } from "./outreachRoutes.ts";
import { handlePath } from "./pathRoutes.ts";
import { ensureWeeksSafe } from "./weeks.ts";
import { homePhrase } from "./factsLoad.ts";
import { ringOf } from "./facts.ts";
import { buildCoachHome, isCoachTimeZone, localDateAt } from "./home.ts";

export interface CoachStoreResolver {
  coachProject(space: SpaceContext, projectId: unknown): Promise<{ id: string; name?: string }>;
  forProject(space: SpaceContext, projectId: unknown): Promise<CoachStore>;
}

const GOAL_STATUSES: readonly CoachGoalStatus[] = ["active", "paused", "completed", "cancelled"];
const COMMITMENT_STATUSES: readonly CoachCommitmentStatus[] = ["open", "done", "skipped", "cancelled"];
const ROUTINE_STATUSES: readonly CoachRoutineStatus[] = ["active", "paused", "archived"];

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

const optionalString = (value: unknown): string | undefined =>
  value === undefined || value === null || value === "" ? undefined : String(value);

const optionalNumber = (value: unknown): number | undefined =>
  value === undefined || value === null || value === "" ? undefined : Number(value);

const optionalBoolean = (value: unknown, name: string): boolean | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw invalid(`${name} must be a boolean`);
  return value;
};

const queryNumber = (value: string | null): number | undefined =>
  value === null || value === "" ? undefined : Number(value);

const queryEnum = <T extends string>(value: string | null, name: string, allowed: readonly T[]): T | undefined => {
  if (value === null || value === "") return undefined;
  if (!allowed.includes(value as T)) throw invalid(`${name} must be one of: ${allowed.join(", ")}`);
  return value as T;
};

const cadenceOf = (raw: unknown): CoachRoutineCadence => {
  const value = raw as Record<string, unknown> | undefined;
  if (!value || typeof value !== "object") throw invalid("cadence is required");
  if (value.kind === "daily") return { kind: "daily" };
  if (value.kind === "weekly") {
    return { kind: "weekly", days: Array.isArray(value.days) ? value.days.map(Number) : [] };
  }
  if (value.kind === "interval") return { kind: "interval", everyDays: Number(value.everyDays) };
  throw invalid("unsupported cadence kind");
};

/** The one line about the day ("Один рядок про день"). */
export const DAY_REFLECTION_MAX = 280;

export function personalCoachRoutes(service: CoachStoreResolver, now: () => number = Date.now): RouteHandler {
  return async (request) => {
    if (!request.path.startsWith("/api/personal-coach")) return false;
    const projectId = await coachProjectIdOf(request, service);
    const store = await service.forProject(request.space, projectId);
    const { path, method, url, json } = request;

    if (path === "/api/personal-coach/home" && method === "GET") {
      const project = await service.coachProject(request.space, projectId);
      ensureWeeksSafe(store, now());
      const home = buildCoachHome(store, { now: now() });
      json(200, {
        ...home, ring: ringOf(home.today.count), phrase: homePhrase(store, now(), home.today.count),
        fromCoach: outreachCards(store, now()), ...(project.name ? { projectName: project.name } : {}),
      });
      return true;
    }
    if (path === "/api/personal-coach/reflections/day" && method === "POST") {
      const input = await request.body();
      const text = typeof input.text === "string" ? input.text.trim() : "";
      if (!text) throw invalid("text is required");
      if (text.length > DAY_REFLECTION_MAX) throw invalid(`text exceeds ${DAY_REFLECTION_MAX} characters`);
      const zone = store.profile().timeZone;
      const saved = store.upsertDayReflection(localDateAt(now(), isCoachTimeZone(zone) ? zone : "UTC").key, text);
      json(200, { text: saved.text, at: saved.createdAt });
      return true;
    }
    if (handlePath(request, store, now(), json)) return true;

    if (path === "/api/personal-coach/settings" && method === "GET") {
      json(200, { revision: store.revision(), profile: store.profile() });
      return true;
    }
    if (path === "/api/personal-coach/settings" && method === "PUT") {
      const input = await request.body();
      const timeZone = optionalString(input.timeZone);
      const challengeAssumptions = optionalBoolean(input.challengeAssumptions, "challengeAssumptions");
      if (timeZone !== undefined && !isCoachTimeZone(timeZone)) throw invalid("timeZone must be a valid IANA time zone");
      json(200, store.updateProfile({
        ...(input.tone !== undefined ? { tone: String(input.tone) as CoachTone } : {}),
        ...(input.initiative !== undefined ? { initiative: String(input.initiative) as CoachInitiative } : {}),
        ...(timeZone !== undefined ? { timeZone } : {}),
        ...(challengeAssumptions !== undefined ? { challengeAssumptions } : {}),
        // The coaching rhythm (Active / Moderate / Off); `updateProfile` validates it.
        ...(input.rhythm !== undefined ? { rhythm: String(input.rhythm) as CoachRhythm } : {}),
        // onboardingState is intentionally not client-writable here. The
        // Coach onboarding tool owns that transition after explicit choices.
      }));
      return true;
    }

    if (path === "/api/personal-coach/goals" && method === "GET") {
      const status = queryEnum(url.searchParams.get("status"), "status", GOAL_STATUSES);
      json(200, { goals: store.listGoals(status) });
      return true;
    }
    if (path === "/api/personal-coach/goals" && method === "POST") {
      const input = await request.body();
      json(200, store.createGoal({
        ...(optionalString(input.areaId) ? { areaId: optionalString(input.areaId)! } : {}),
        title: String(input.title ?? ""),
        ...(optionalString(input.desiredOutcome) ? { desiredOutcome: optionalString(input.desiredOutcome)! } : {}),
        ...(optionalString(input.why) ? { why: optionalString(input.why)! } : {}),
        ...(input.priority !== undefined ? { priority: Number(input.priority) as 1 | 2 | 3 } : {}),
        ...(optionalNumber(input.targetAt) !== undefined ? { targetAt: optionalNumber(input.targetAt)! } : {}),
        ...(input.measure !== undefined ? { measure: input.measure } : {}),
      }));
      return true;
    }
    let match = path.match(/^\/api\/personal-coach\/goals\/([^/]+)\/measure$/);
    if (match && method === "POST") {
      const input = await request.body();
      try {
        json(200, store.logMeasure(decodeURIComponent(match[1]!), { value: input.value, note: input.note }));
      } catch (cause) {
        if ((cause as { code?: string }).code !== "no-measure") throw cause;
        json(400, { error: "no-measure" });
      }
      return true;
    }
    if (match && method === "GET") {
      const limit = queryNumber(url.searchParams.get("limit"));
      json(200, { entries: store.listMeasureEntries(decodeURIComponent(match[1]!), limit ?? 60) });
      return true;
    }
    match = path.match(/^\/api\/personal-coach\/goals\/([^/]+)\/primary$/);
    if (match && method === "POST") {
      // "Primary goal" is the visible name of the top priority band. Making a
      // goal primary is a first-class user decision, not a hidden number.
      json(200, store.setPrimaryGoal(decodeURIComponent(match[1]!)));
      return true;
    }
    if (path === "/api/personal-coach/goals/primary" && method === "DELETE") {
      store.setPrimaryGoal(null);
      json(200, { goals: store.listGoals("active") });
      return true;
    }
    match = path.match(/^\/api\/personal-coach\/goals\/([^/]+)$/);
    if (match && method === "PATCH") {
      const input = await request.body();
      const areaId = input.areaId === null ? null : optionalString(input.areaId);
      const targetAt = input.targetAt === null ? null : optionalNumber(input.targetAt);
      json(200, store.updateGoal(decodeURIComponent(match[1]!), {
        ...(input.areaId !== undefined ? { areaId: areaId ?? null } : {}),
        ...(input.title !== undefined ? { title: String(input.title) } : {}),
        ...(input.desiredOutcome !== undefined ? { desiredOutcome: input.desiredOutcome === null ? null : String(input.desiredOutcome) } : {}),
        ...(input.why !== undefined ? { why: input.why === null ? null : String(input.why) } : {}),
        ...(input.status !== undefined ? { status: String(input.status) as CoachGoalStatus } : {}),
        ...(input.priority !== undefined ? { priority: Number(input.priority) as 1 | 2 | 3 } : {}),
        ...(input.targetAt !== undefined ? { targetAt: targetAt ?? null } : {}),
        ...(input.measure !== undefined ? { measure: input.measure } : {}),
      }));
      return true;
    }

    if (path === "/api/personal-coach/commitments" && method === "GET") {
      const status = queryEnum(url.searchParams.get("status"), "status", COMMITMENT_STATUSES);
      json(200, {
        commitments: store.listCommitments({
          ...(status ? { status } : {}),
          ...(url.searchParams.get("goalId") ? { goalId: url.searchParams.get("goalId")! } : {}),
          ...(queryNumber(url.searchParams.get("from")) !== undefined ? { from: queryNumber(url.searchParams.get("from"))! } : {}),
          ...(queryNumber(url.searchParams.get("to")) !== undefined ? { to: queryNumber(url.searchParams.get("to"))! } : {}),
          ...(queryNumber(url.searchParams.get("limit")) !== undefined ? { limit: queryNumber(url.searchParams.get("limit"))! } : {}),
        }),
      });
      return true;
    }
    if (path === "/api/personal-coach/commitments" && method === "POST") {
      const input = await request.body();
      json(200, store.createCommitment({
        ...(optionalString(input.goalId) ? { goalId: optionalString(input.goalId)! } : {}),
        title: String(input.title ?? ""),
        ...(optionalNumber(input.plannedFor) !== undefined ? { plannedFor: optionalNumber(input.plannedFor)! } : {}),
        ...(optionalNumber(input.dueAt) !== undefined ? { dueAt: optionalNumber(input.dueAt)! } : {}),
        ...(input.estimateMinutes !== undefined ? { estimateMinutes: Number(input.estimateMinutes) } : {}),
        // Direct REST creation is a user action. Agent/import provenance must
        // come from their dedicated trusted flows, never client-supplied tags.
        source: "user",
      }));
      return true;
    }
    match = path.match(/^\/api\/personal-coach\/commitments\/([^/]+)\/reopen$/);
    if (match && method === "POST") {
      const input = await request.body();
      json(200, store.reopenCommitment(
        decodeURIComponent(match[1]!),
        typeof input.reminderAt === "string" ? input.reminderAt : null,
      ));
      return true;
    }
    match = path.match(/^\/api\/personal-coach\/commitments\/([^/]+)$/);
    if (match && method === "PATCH") {
      const input = await request.body();
      const numberOrNull = (value: unknown, name: string): number | null | undefined => {
        if (value === undefined || value === null) return value;
        if (typeof value !== "number") throw invalid(`${name} must be a number or null`);
        return value;
      };
      const estimate = numberOrNull(input.estimateMinutes, "estimateMinutes");
      const dueAt = numberOrNull(input.dueAt, "dueAt");
      const plannedFor = numberOrNull(input.plannedFor, "plannedFor");
      if (plannedFor === null) throw invalid("plannedFor cannot be removed");
      if (input.title !== undefined && typeof input.title !== "string") throw invalid("title must be text");
      if (input.goalId !== undefined && input.goalId !== null && typeof input.goalId !== "string") throw invalid("goalId must be text or null");
      json(200, store.updateCommitment(decodeURIComponent(match[1]!), {
        ...(input.title !== undefined ? { title: input.title as string } : {}),
        ...(estimate !== undefined ? { estimateMinutes: estimate } : {}),
        ...(dueAt !== undefined ? { dueAt } : {}),
        ...(plannedFor !== undefined ? { plannedFor } : {}),
        ...(input.goalId !== undefined ? { goalId: (input.goalId || null) as string | null } : {}),
      }));
      return true;
    }
    match = path.match(/^\/api\/personal-coach\/commitments\/([^/]+)\/(complete|reschedule|skip|cancel)$/);
    if (match && method === "POST") {
      const id = decodeURIComponent(match[1]!);
      const action = match[2]!;
      if (action === "complete") {
        const variant = (await request.body()).variant;
        if (variant !== undefined && variant !== null && variant !== "easy") throw invalid('variant must be "easy"');
        json(200, store.completeCommitment(id, variant === "easy" ? "easy" : undefined));
        return true;
      }
      const input = await request.body();
      if (action === "reschedule") {
        if (input.dueAt !== undefined && input.dueAt !== null && typeof input.dueAt !== "number") throw invalid("dueAt must be a number or null");
        json(200, store.rescheduleCommitment(
          id,
          Number(input.plannedFor),
          optionalString(input.reason),
          input.dueAt === undefined ? undefined : input.dueAt as number | null,
        ));
        return true;
      }
      if (action === "skip") {
        json(200, store.skipCommitment(id, optionalString(input.reason)));
        return true;
      }
      json(200, store.cancelCommitment(id, optionalString(input.reason)));
      return true;
    }

    if (path === "/api/personal-coach/routines" && method === "GET") {
      const status = queryEnum(url.searchParams.get("status"), "status", ROUTINE_STATUSES);
      json(200, { routines: store.listRoutines(status) });
      return true;
    }
    if (path === "/api/personal-coach/routines" && method === "POST") {
      const input = await request.body();
      json(200, store.createRoutine({
        ...(optionalString(input.goalId) ? { goalId: optionalString(input.goalId)! } : {}),
        title: String(input.title ?? ""),
        cadence: cadenceOf(input.cadence),
        ...(input.preferredMinuteOfDay !== undefined
          ? { preferredMinuteOfDay: Number(input.preferredMinuteOfDay) }
          : {}),
      }));
      return true;
    }
    match = path.match(/^\/api\/personal-coach\/routines\/([^/]+)\/(done|skip|reopen)$/);
    if (match && method === "POST") {
      const routineId = decodeURIComponent(match[1]!);
      const action = match[2]!;
      const input = await request.body();
      // The day is resolved from the Coach time zone on the server. A client
      // clock or a stale tab can never resolve the wrong calendar day.
      const dateKey = optionalString(input.date)
        ?? localDateAt(Date.now(), store.profile().timeZone).key;
      if (action === "reopen") {
        store.clearRoutineOccurrence(routineId, dateKey);
        json(200, { routineId, dateKey });
        return true;
      }
      json(200, store.setRoutineOccurrence({
        routineId,
        dateKey,
        status: action === "done" ? "done" : "skipped",
        ...(optionalString(input.reason) ? { reason: optionalString(input.reason)! } : {}),
      }));
      return true;
    }
    if (path === "/api/personal-coach/routine-occurrences" && method === "GET") {
      json(200, {
        occurrences: store.listRoutineOccurrences({
          ...(url.searchParams.get("routineId") ? { routineId: url.searchParams.get("routineId")! } : {}),
          ...(queryNumber(url.searchParams.get("limit")) !== undefined
            ? { limit: queryNumber(url.searchParams.get("limit"))! }
            : {}),
        }),
      });
      return true;
    }
    match = path.match(/^\/api\/personal-coach\/routines\/([^/]+)$/);
    if (match && method === "PATCH") {
      const input = await request.body();
      json(200, store.updateRoutine(decodeURIComponent(match[1]!), {
        ...(input.goalId !== undefined ? { goalId: input.goalId === null ? null : String(input.goalId) } : {}),
        ...(input.title !== undefined ? { title: String(input.title) } : {}),
        ...(input.cadence !== undefined ? { cadence: cadenceOf(input.cadence) } : {}),
        ...(input.preferredMinuteOfDay !== undefined
          ? { preferredMinuteOfDay: input.preferredMinuteOfDay === null ? null : Number(input.preferredMinuteOfDay) }
          : {}),
        ...(input.status !== undefined ? { status: String(input.status) as CoachRoutineStatus } : {}),
      }));
      return true;
    }

    if (path === "/api/personal-coach/checkins" && method === "POST") {
      const input = await request.body();
      if (input.mood !== undefined) {
        json(200, store.recordCheckIn({
          mood: input.mood as number,
          ...(optionalString(input.note) ? { note: optionalString(input.note)! } : {}),
        }));
        return true;
      }
      json(200, store.recordCheckIn({
        energy: Number(input.energy),
        focus: Number(input.focus),
        ...(optionalString(input.note) ? { note: optionalString(input.note)! } : {}),
      }));
      return true;
    }

    if (path === "/api/personal-coach/activity" && method === "GET") {
      json(200, {
        events: store.listEvents({
          ...(queryNumber(url.searchParams.get("sinceSeq")) !== undefined
            ? { sinceSeq: queryNumber(url.searchParams.get("sinceSeq"))! }
            : {}),
          ...(url.searchParams.get("entityType") ? { entityType: url.searchParams.get("entityType")! } : {}),
          ...(url.searchParams.get("entityId") ? { entityId: url.searchParams.get("entityId")! } : {}),
          ...(queryNumber(url.searchParams.get("limit")) !== undefined
            ? { limit: queryNumber(url.searchParams.get("limit"))! }
            : {}),
        }),
      });
      return true;
    }

    return false;
  };
}
