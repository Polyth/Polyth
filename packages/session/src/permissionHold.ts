// Pure: what a request's own events say about its hold. Browser-safe.
import type { SessionEvent } from "@polyth/contracts";

/** Let out by a person: leaves at `until` (server clock), or stands still. */
export interface PermissionHold { until: number | null; by?: string }

/** The hold of one open request after `event`; feed it every event of that
 *  request in order. undefined: open, or no longer open at all. */
export function foldPermissionHold(
  held: PermissionHold | undefined,
  event: Pick<SessionEvent, "type" | "data">,
): PermissionHold | undefined {
  if (event.type === "permission/held") {
    const { until, by } = event.data;
    return {
      until: typeof until === "number" && Number.isFinite(until) ? until : null,
      ...(typeof by === "string" && by ? { by } : {}),
    };
  }
  return event.type === "permission/hold-cancelled" || event.type === "permission/requested"
    || event.type === "permission/resolved" || event.type === "permission/expired"
    ? undefined
    : held;
}
