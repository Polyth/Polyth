import type { RouteHandler } from "@polyth/contracts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachPracticeHold } from "./index.ts";
import type { CoachStoreResolver } from "./routes.ts";

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

/** `POST /api/personal-coach/hold/release` `{ itemId? }`: lift one item's hold or every hold of the project;
 *  not what waits for an answer: strong pain and a doctor's word are let go in the conversation alone. */
export function personalCoachHoldRoutes(service: CoachStoreResolver): RouteHandler {
  return async (request) => {
    if (request.path !== "/api/personal-coach/hold/release" || request.method !== "POST") return false;
    const store = await service.forProject(request.space, await coachProjectIdOf(request, service));
    const input = await request.body();
    let itemId: string | undefined;
    if (input.itemId !== undefined && input.itemId !== null) {
      if (typeof input.itemId !== "string" || !input.itemId.trim() || input.itemId.trim().length > 200) {
        throw invalid("itemId must be text between 1 and 200 characters");
      }
      itemId = input.itemId.trim();
    }
    const holds = store.listPracticeHolds({ activeOnly: true });
    const waits = new Set(holds.filter((hold: CoachPracticeHold) => hold.whole || hold.doctor).map((hold) => hold.itemId));
    if (itemId && waits.has(itemId)) throw Object.assign(new Error("this hold waits for the person's answer"), { code: "conflict" });
    const free = itemId ? [itemId] : [...new Set(holds.map((hold) => hold.itemId))].filter((id) => !waits.has(id));
    const released = free.reduce((count, id) => count + store.releasePracticeHold({ itemId: id }), 0);
    request.json(200, { released });
    return true;
  };
}
