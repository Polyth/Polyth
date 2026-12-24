// Endpoint continuity of a runtime whose native session is a local file
// Polyth records and checks (HarnessContext.nativeContinuity,
// docs/architecture/multi-harness.md#verified-native-continuity).
import type { HarnessContext } from "@polyth/contracts";

/** `verified` when a later process may continue the native session this
 *  runtime runs now (`nativeId`, empty before it has one). Only for an
 *  authority whose id stays the same across processes. */
export function recordedNativeContinuity(
  context: Pick<HarnessContext, "nativeContinuity" | "remote" | "privateSession" | "privateHistoryDir">,
  nativeId: string,
): "verified" | "generation-only" {
  const check = context.nativeContinuity;
  // A private session lives only in its process, unless Polyth keeps its file.
  if (!check || context.remote || (context.privateSession && !context.privateHistoryDir)) return "generation-only";
  if (check.verified) return "verified";
  // The session that failed the check, or none yet (it is the one about to be
  // reopened): a new one it starts is recorded from its first turn.
  return nativeId !== "" && nativeId !== check.nativeSessionId ? "verified" : "generation-only";
}
