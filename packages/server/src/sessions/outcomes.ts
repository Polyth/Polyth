import type { MutationOutcome } from "@polyth/contracts";
import { redactSecrets } from "@polyth/plugins";

export const isMutationOutcome = <T,>(value: unknown): value is MutationOutcome<T> => {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "confirmed" || kind === "rejected" || kind === "unknown";
};

export const knownRejection = (error: unknown): { code: string; message: string } | null => {
  const code = typeof error === "object" && error !== null
    && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : "";
  // A timeout is not a rejection: the runtime may still have executed the
  // mutation, so it settles as unknown (see the runtime-timeout path below).
  if (!["invalid-input", "unsupported", "not-found", "conflict", "history-mismatch"].includes(code)) {
    return null;
  }
  return {
    code,
    message: error instanceof Error ? error.message : "runtime rejected the mutation",
  };
};

export const outcomeError = <T,>(outcome: Exclude<MutationOutcome<T>, { kind: "confirmed" }>): Error => {
  if (outcome.kind === "rejected") {
    return Object.assign(new Error(outcome.message), {
      code: outcome.code,
      mutationOutcome: "rejected",
      retryability: "never",
    });
  }
  // The harness's own words ("Claude Code did not confirm the operation
  // (…)") travel as `details` for the person's "Copy error" report; the
  // message stays the stable contract. Redacted and capped like a log line.
  const details = outcome.message ? redactSecrets(outcome.message).slice(0, 600) : "";
  return Object.assign(new Error("upstream outcome is unknown; reconciliation is required"), {
    code: "outcome-unknown",
    operationId: outcome.operationId,
    mutationOutcome: "unknown",
    retryability: "never",
    ...(details ? { details } : {}),
  });
};
