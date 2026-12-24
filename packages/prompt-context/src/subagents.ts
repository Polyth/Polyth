// What the Space's policy says about a subagent's chat. Server only.
import { ACCOUNT_CONNECTORS_SOURCE_ID, DELEGATED_WORKER_SOURCE_ID, type ContextSourceRef, type ContextSourceState } from "@polyth/plugins";
import { DEFAULT_POLICY, ON_DEMAND_PROFILE_ID, ruleFor, ruleKeyFor, type ContextPolicyDoc, type ContextProfile } from "./types.ts";

/** The answer for a subagent's chat. The Space's own rules hold, `on`
 *  included; without one the server's worker set decides (`undefined`). The
 *  shipped profile's `on` rules keep everyday tools listed and are nobody's
 *  wish for a subagent's text, so they count as no rule here. */
export function subagentRule(
  policy: ContextPolicyDoc,
  profile: ContextProfile | undefined,
  source: ContextSourceRef,
): ContextSourceState | undefined {
  // No profile lists the harness's own connectors: the switch alone decides.
  if (source.id === ACCOUNT_CONNECTORS_SOURCE_ID) return policy.subagentStart === "full" ? "on" : undefined;
  const rule = ruleFor(profile, source);
  if (policy.subagentStart === "full") return rule ?? (source.id === DELEGATED_WORKER_SOURCE_ID ? "off" : "on");
  if (rule !== "on" || source.kind === "tool" || profile!.id !== ON_DEMAND_PROFILE_ID) return rule;
  const key = ruleKeyFor(profile!, source)!;
  return DEFAULT_POLICY.profiles[0]!.rules[key] === "on" ? undefined : rule;
}
