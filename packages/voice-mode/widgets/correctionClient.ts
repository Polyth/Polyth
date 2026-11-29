// The browser side of routing words spoken while the agent works. The
// controller owns the time limit (through `signal`); nothing here throws.
import type { CorrectionDelivery, CorrectionRequest } from "../src/correctionRoutes.ts";

export type CorrectionOutcome =
  | { kind: "delivery"; delivery: CorrectionDelivery }
  /** No small model (or no direct completion, or no grant here): stop asking. */
  | { kind: "unconfigured" }
  /** The server's rate limit: these words wait, keep asking. */
  | { kind: "limited" }
  | { kind: "failed" };

export async function requestCorrection(request: CorrectionRequest, signal: AbortSignal): Promise<CorrectionOutcome> {
  try {
    const response = await fetch("/api/voice-mode/route", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal,
    });
    if (response.status === 429) return { kind: "limited" };
    if (response.status === 503 || response.status === 403 || response.status === 404) return { kind: "unconfigured" };
    if (!response.ok) return { kind: "failed" };
    const body = await response.json().catch(() => null) as { delivery?: unknown; failed?: unknown } | null;
    if (body?.failed === true || (body?.delivery !== "steer" && body?.delivery !== "queue")) return { kind: "failed" };
    return { kind: "delivery", delivery: body.delivery };
  } catch {
    return { kind: "failed" };
  }
}
