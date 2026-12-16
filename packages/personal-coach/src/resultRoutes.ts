import type { RouteHandler } from "@polyth/contracts";
import type { CoachPracticeResult, CoachStore } from "./index.ts";
import { localDateAt, shiftLocalDate } from "./home.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachStoreResolver } from "./routes.ts";
import { applyOffer, buildResultResponse, offerFor, resultItem } from "./results.ts";
import { sameAmount, type CoachFeel, type CoachRunAmount, type CoachRunOutcome } from "./runReply.ts";

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const FEELS: readonly CoachFeel[] = ["easy", "ok", "hard"];
const OUTCOMES: readonly CoachRunOutcome[] = ["done", "partial", "easy"];
const NOTE_MAX = 280;

const count = (value: unknown, name: string, max: number): number | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) throw fail("invalid-input", `${name} must be an integer from 0 to ${max}`);
  return value;
};

/** A client amount, validated to the two shapes the contract allows. */
function parseAmount(value: unknown): CoachRunAmount {
  if (!isRecord(value)) throw fail("invalid-input", "to must be an object");
  const whole = (n: unknown, name: string, max: number): number => {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > max) throw fail("invalid-input", `${name} must be an integer from 1 to ${max}`);
    return n;
  };
  if (value.minutes !== undefined) return { minutes: whole(value.minutes, "to.minutes", 600) };
  return {
    reps: whole(value.reps, "to.reps", 10_000),
    ...(value.sets !== undefined ? { sets: whole(value.sets, "to.sets", 20) } : {}),
    ...(value.unit !== undefined ? { unit: String(value.unit) } : {}),
  };
}

export function personalCoachResultRoutes(service: CoachStoreResolver): RouteHandler {
  return async (request) => {
    if (!request.path.startsWith("/api/personal-coach/results")) return false;
    const store: CoachStore = await service.forProject(request.space, await coachProjectIdOf(request, service));
    const { path, method, json } = request;
    const now = Date.now();
    const timeZone = store.profile().timeZone;

    if (path === "/api/personal-coach/results" && method === "POST") {
      const input = await request.body();
      const kind = input.kind;
      if (kind !== "routine" && kind !== "commitment") throw fail("invalid-input", "kind must be routine or commitment");
      if (typeof input.id !== "string" || !input.id) throw fail("invalid-input", "id is required");
      if (!OUTCOMES.includes(input.outcome as CoachRunOutcome)) throw fail("invalid-input", `outcome must be one of: ${OUTCOMES.join(", ")}`);
      const outcome = input.outcome as CoachRunOutcome;
      if (input.date !== undefined && input.date !== null && (typeof input.date !== "string" || !DATE_KEY.test(input.date))) {
        throw fail("invalid-input", "date must be YYYY-MM-DD");
      }
      const stepsDone = count(input.stepsDone, "stepsDone", 100);
      const stepsTotal = count(input.stepsTotal, "stepsTotal", 100);
      const activeSeconds = count(input.activeSeconds, "activeSeconds", 86_400);
      if (stepsDone !== undefined && stepsTotal !== undefined && stepsDone > stepsTotal) throw fail("invalid-input", "stepsDone exceeds stepsTotal");
      const itemId = input.id;

      // The item first: a foreign or unknown id is a plain not-found.
      const routine = kind === "routine" ? store.getRoutine(itemId) : undefined;
      const commitment = kind === "commitment" ? store.getCommitment(itemId) : undefined;
      if (!routine && !commitment) throw fail("not-found", "item not found");

      const today = localDateAt(now, timeZone);
      const date = typeof input.date === "string" ? input.date : today.key;
      if (date !== today.key && date !== shiftLocalDate(today, -1, timeZone).key) {
        json(400, { error: "invalid-date" });
        return true;
      }
      if (kind === "commitment" && outcome === "partial") {
        json(400, { error: "partial-not-allowed" });
        return true;
      }
      if ((routine && routine.status !== "active") || (commitment && commitment.status === "cancelled")) {
        json(409, { error: "not-open" });
        return true;
      }

      if (routine) {
        store.setRoutineOccurrence({ routineId: routine.id, dateKey: date, status: "done", ...(outcome !== "done" ? { reason: outcome } : {}) });
      } else {
        store.completeCommitment(itemId, outcome === "easy" ? "easy" : undefined);
      }
      const saved = store.savePracticeResult({
        kind, itemId, date, outcome,
        ...(stepsDone !== undefined ? { stepsDone } : {}),
        ...(stepsTotal !== undefined ? { stepsTotal } : {}),
        ...(activeSeconds !== undefined ? { activeSeconds } : {}),
      });
      json(200, buildResultResponse(store, saved, now));
      return true;
    }

    const match = path.match(/^\/api\/personal-coach\/results\/([^/]+)(\/offer)?$/);
    if (!match) return false;
    const id = decodeURIComponent(match[1]!);
    const record = store.getPracticeResult(id);
    if (!record) throw fail("not-found", "result not found");

    if (!match[2] && method === "PATCH") {
      const input = await request.body();
      let current: CoachPracticeResult = record;
      let patch: Parameters<CoachStore["updatePracticeResult"]>[1] = {};
      if (input.feel !== undefined) {
        if (input.feel !== null && !FEELS.includes(input.feel as CoachFeel)) throw fail("invalid-input", `feel must be one of: ${FEELS.join(", ")}`);
        patch = { ...patch, feel: input.feel as CoachFeel | null };
      }
      if (input.note !== undefined) {
        if (input.note !== null && typeof input.note !== "string") throw fail("invalid-input", "note must be a string");
        const note = typeof input.note === "string" ? input.note.trim() : "";
        if (note.length > NOTE_MAX) throw fail("invalid-input", `note exceeds ${NOTE_MAX} characters`);
        patch = { ...patch, note: note || null };
      }
      if (input.measureValue !== undefined) {
        const value = input.measureValue;
        if (value !== null && (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1e9)) {
          throw fail("invalid-input", "measureValue must be a finite number or null");
        }
        if (value === null) {
          if (record.measureEntryId) {
            store.deleteMeasureEntry(record.measureEntryId);
            patch = { ...patch, measureEntryId: null };
          }
        } else {
          const linked = record.measureEntryId ? store.getMeasureEntry(record.measureEntryId) : undefined;
          if (linked) {
            store.updateMeasureEntry(linked.id, value);
          } else {
            const goalId = resultItem(store, record.kind, record.itemId)?.goalId;
            if (!goalId || !store.getGoal(goalId)?.measure) {
              json(400, { error: "no-measure" });
              return true;
            }
            patch = { ...patch, measureEntryId: store.logMeasure(goalId, { value }).entry.id };
          }
        }
      }
      if (Object.keys(patch).length > 0) current = store.updatePracticeResult(id, patch);
      json(200, buildResultResponse(store, current, now));
      return true;
    }

    if (match[2] && method === "POST") {
      const input = await request.body();
      if (typeof input.accept !== "boolean") throw fail("invalid-input", "accept must be a boolean");
      if (record.kind !== "routine") throw fail("invalid-input", "only a routine result has an offer");
      const routine = store.getRoutine(record.itemId);
      if (!routine) throw fail("not-found", "item not found");
      if (!input.accept) {
        json(200, buildResultResponse(store, store.updatePracticeResult(id, { offerState: "declined" }), now));
        return true;
      }
      const to = parseAmount(input.to);
      if (input.stepIndex !== undefined && (typeof input.stepIndex !== "number" || !Number.isInteger(input.stepIndex) || input.stepIndex < 0)) {
        throw fail("invalid-input", "stepIndex must be a non-negative integer");
      }
      const offer = offerFor(store, routine, record);
      if (!offer || offer.stepIndex !== input.stepIndex || !sameAmount(offer.to, to)) {
        json(409, { error: "offer-changed", reply: buildResultResponse(store, record, now).reply });
        return true;
      }
      applyOffer(store, routine, offer);
      const updated = store.updatePracticeResult(id, {
        offerState: "accepted",
        adjustment: { ...(offer.stepIndex !== undefined ? { stepIndex: offer.stepIndex } : {}), title: offer.title, from: offer.from, to: offer.to },
      });
      json(200, buildResultResponse(store, updated, now));
      return true;
    }

    if (!match[2] && method === "DELETE") {
      // Reopen the item for that date. An applied adjustment stays.
      if (record.kind === "routine") {
        if (store.getRoutine(record.itemId)) store.clearRoutineOccurrence(record.itemId, record.date);
      } else {
        const commitment = store.getCommitment(record.itemId);
        if (commitment && (commitment.status === "done" || commitment.status === "skipped")) store.reopenCommitment(record.itemId);
      }
      if (record.measureEntryId) store.deleteMeasureEntry(record.measureEntryId);
      store.deletePracticeResult(id);
      json(200, { ok: true });
      return true;
    }
    return false;
  };
}
