// How a failed settings write is treated, shared by settingsSync.ts (the
// account blob) and autosave.ts (store-backed settings documents).

import { errorCodeOf, httpStatusOf } from "@polyth/session/web-api";
import { tr } from "../i18n/index.ts";

export type FailureKind = "conflict" | "transient" | "permanent";

/** Backoff for transient failures; the network returning retries at once. */
export const SAVE_RETRY_BACKOFF_MS: readonly number[] = [1000, 2000, 4000, 8000, 15000, 30000];

export function retryDelay(attempt: number): number {
  return SAVE_RETRY_BACKOFF_MS[Math.min(attempt, SAVE_RETRY_BACKOFF_MS.length - 1)]!;
}

/** conflict: the revision moved — re-read, merge, send again.
 *  transient: no answer, 5xx, 429, timeout, signed out — keep and retry.
 *  permanent: the server refused this value (400/403/404/413/422). */
export function classifySaveFailure(error: unknown): FailureKind {
  const code = errorCodeOf(error);
  const status = httpStatusOf(error);
  if (code === "conflict" || status === 409 || status === 412) return "conflict";
  if (status === 0 || status === 401 || status === 408 || status === 425 || status === 429 || status >= 500) return "transient";
  return "permanent";
}

/** Copy for a change kept locally and retried. */
export function waitingMessage(): string {
  return typeof navigator !== "undefined" && navigator.onLine === false
    ? tr("settings.autosave.offline")
    : tr("settings.autosave.retrying");
}

/** Copy for a refused change whose fields were put back. */
export function rejectionMessage(error: unknown): string {
  const status = httpStatusOf(error);
  const code = errorCodeOf(error);
  if (status === 403 || code === "forbidden") return tr("settings.autosave.forbidden");
  if (status === 404 || code === "not-found") return tr("settings.autosave.gone");
  const detail = error instanceof Error && error.message ? error.message : "";
  return detail ? tr("settings.autosave.rejectedWithValue", { reason: detail }) : tr("settings.autosave.rejected");
}
