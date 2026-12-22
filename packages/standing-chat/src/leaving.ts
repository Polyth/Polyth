// What is leaving a matter, or has just left it: one state for its page, its
// line, the list and the counterpart's name. Read from the open requests of
// its chat and the calls behind them. It never says more than the log does. Pure.
import type { OutgoingEffect } from "@polyth/contracts";

/** open: nothing goes without a press. held: leaves at `until`. stopped: stands
 *  still halfway. going: let out, its end not seen yet. */
export type LeavingState = "open" | "held" | "stopped" | "going" | "gone" | "failed" | "unknown";
/** Why it stands open again; "person": they took it back. */
export type LeavingBack = "person" | "late" | "release-failed" | "server-restarted" | "changed";

export interface Leaving {
  requestId: string;
  tool: string;
  undo: OutgoingEffect["undo"];
  state: LeavingState;
  /** The server's clock, as every time here. */
  until?: number;
  /** When it was let out, and once its end is known, when that was. */
  at?: number;
  back?: LeavingBack;
  /** The matter has said or brought something since: its own words are newer. */
  told?: true;
}

export interface LeavingRequest {
  requestId: string;
  tool?: string | undefined;
  status: "pending" | "resolved";
  reply?: string;
  outgoing?: OutgoingEffect;
  held?: { until: number | null };
  back?: LeavingBack;
  closedAt?: number;
}
export interface LeavingCall { tool: string; status: string; finishTime?: number; output?: string; error?: string }

/** A rarely used tool runs under this name. */
const STAND_IN = "polyth_more_tools";
const SPEAKS = /_matter_(?:say|result)$/;
const UNSEEN = /mutation-outcome-unknown|whether it took effect is unknown/i;
const ORDER: readonly LeavingState[] = ["held", "stopped", "open"];

/** `alive`: its chat still works, so an end that is not there yet may come. */
export function leavingOf(requests: readonly LeavingRequest[], calls: readonly LeavingCall[], alive: boolean): Leaving | null {
  const known = requests.filter((one): one is LeavingRequest & { outgoing: OutgoingEffect } => !!one.outgoing);
  const pending = known.filter(({ status }) => status === "pending").map((one): Leaving => ({
    requestId: one.requestId, tool: one.tool ?? "", undo: one.outgoing.undo,
    ...(one.held ? one.held.until === null ? { state: "stopped" as const } : { state: "held" as const, until: one.held.until }
      : { state: "open" as const, ...(one.back ? { back: one.back } : {}) }),
  }));
  if (pending.length) {
    return pending.reduce((a, b) => (ORDER.indexOf(b.state) - ORDER.indexOf(a.state) || (b.until ?? 0) - (a.until ?? 0)) < 0 ? b : a);
  }
  const last = known.findLast(({ reply }) => reply === "once");
  if (!last?.closedAt) return null;
  const tool = last.tool ?? "";
  const out = { requestId: last.requestId, tool, undo: last.outgoing.undo, at: last.closedAt };
  const end = calls.filter((call) => (tool && call.tool.endsWith(tool)) || call.tool.endsWith(STAND_IN))
    .find(({ status, finishTime }) => (status === "done" || status === "error") && (finishTime ?? 0) >= last.closedAt!);
  const over = (state: LeavingState, at: number): Leaving => ({
    ...out, state, at, ...(calls.some((call) => SPEAKS.test(call.tool) && call.status === "done" && (call.finishTime ?? 0) > at) ? { told: true as const } : {}),
  });
  if (!end) return alive ? { ...out, state: "going" } : over("unknown", last.closedAt);
  if (UNSEEN.test(end.error ?? "") || (end.status === "error" && !end.error)) return over("unknown", last.closedAt);
  return over(end.status === "done" ? "gone" : "failed", end.finishTime!);
}

/** It is on its way or stands halfway: whoever sees it may still take it back. */
export const isHeld = (leaving: Leaving | null | undefined): boolean => leaving?.state === "held" || leaving?.state === "stopped";
/** Whole seconds left; the last one is said until it is over. */
export const secondsLeft = (until: number, now: number): number => Math.max(0, Math.ceil((until - now) / 1_000));
