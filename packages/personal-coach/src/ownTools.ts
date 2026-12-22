import type { AgentCapabilityContributionRegistry, AgentToolAuthorizationGrant } from "@polyth/contracts";

/**
 * The coach keeps its own records without a card on every call. `inOwnTalk`
 * says whether the call comes from a person's own conversation with this coach;
 * anywhere else, and for every tool that is not the coach's, the usual approval
 * applies. A tool that brings its own answer (the matters') keeps it.
 */
export function ownTools(
  registry: AgentCapabilityContributionRegistry,
  inOwnTalk: (grant: AgentToolAuthorizationGrant) => Promise<boolean>,
): AgentCapabilityContributionRegistry {
  return {
    ...registry,
    register: (owner, contribution) => registry.register(owner, contribution.descriptor.kind === "tool"
      ? { ...contribution, autoApprove: contribution.autoApprove ?? inOwnTalk, answersHarness: true }
      : contribution),
  };
}
