// Shared by the server entry and the widgets: types and pure rule resolution
// only. Nothing here may import a Node API.
import type { ContextSourceRef, ContextSourceReport, ContextSourceState } from "@polyth/plugins";

export const CONTEXT_PACKAGE_ID = "prompt-context";
export const CONTEXT_POLICY_PATH = "/api/prompt-context/policy";
export const CONTEXT_REPORT_PATH = "/api/prompt-context/report";

/** The profile every scope uses until another is assigned: no rules, so
 *  everything is delivered. It cannot be edited or removed. */
export const FULL_PROFILE_ID = "full";

export const MAX_PROFILES = 16;
export const MAX_RULES = 512;
export const MAX_ASSIGNMENTS = 256;
export const PROFILE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** A rule key names one source by its id (`behavior:todos`,
 *  `todos.tool`), every source of a package (`owner:todos`) or every source of
 *  a kind (`kind:tool`). The most specific key that has a rule wins:
 *  id, then owner, then kind. */
export type ContextRuleKey = string;

export interface ContextProfile {
  id: string;
  name: string;
  rules: Record<ContextRuleKey, ContextSourceState>;
}

export interface ContextPolicyDoc {
  /** Bumped by every save; a save must name the revision it read. */
  revision: number;
  /** Custom profiles. The `full` profile is implied and never stored. */
  profiles: ContextProfile[];
  assignments: {
    /** Profile of the whole Space. */
    space: string;
    /** Project id → profile id. A project's own profile wins over a harness's. */
    projects: Record<string, string>;
    /** Harness id → profile id. */
    harnesses: Record<string, string>;
  };
}

export const EMPTY_POLICY: ContextPolicyDoc = {
  revision: 0,
  profiles: [],
  assignments: { space: FULL_PROFILE_ID, projects: {}, harnesses: {} },
};

export const ON_DEMAND_PROFILE_ID = "tools-on-demand";

/** The policy of a Space that has not saved one. OpenCode sends every tool
 *  schema with every request and defers none (Claude Code defers them
 *  natively), so Polyth's ~70 package tools alone cost about 35k tokens per
 *  request there: minutes of prefill on a local model and a context that is
 *  full before the chat starts. OpenCode therefore starts on a profile that
 *  keeps everyday tools and loads the rest through `polyth_more_tools`. It is
 *  an ordinary profile, so the Space can edit or unassign it. */
export const DEFAULT_POLICY: ContextPolicyDoc = {
  revision: 0,
  profiles: [{
    id: ON_DEMAND_PROFILE_ID,
    name: "Tools on demand",
    rules: {
      "kind:tool": "lazy",
      "owner:memory": "on",
      "owner:wait": "on",
      "owner:web-search": "on",
      "owner:files": "on",
      "owner:todos": "on",
      "owner:harness-runtime": "on",
      "owner:session-folders": "on",
      "owner:secure-safe": "on",
    },
  }],
  assignments: {
    space: FULL_PROFILE_ID,
    projects: {},
    harnesses: { opencode: ON_DEMAND_PROFILE_ID },
  },
};

export interface ContextPolicySnapshot {
  policy: ContextPolicyDoc;
  /** Whether the caller's Space role may save the policy. */
  canManage: boolean;
}

export interface ContextPolicySaveRequest {
  policy: Omit<ContextPolicyDoc, "revision">;
  expectedRevision: number;
}

export interface ContextReportTotals {
  /** Characters in the first prompt (sources that are `on`, plus what a
   *  `lazy` tool still costs). */
  chars: number;
  /** Characters loaded only on demand. */
  deferredChars: number;
  /** Characters the policy keeps out entirely. */
  savedChars: number;
}

export interface ContextReport {
  /** The profile that answers for this scope. */
  profileId: string;
  sources: ContextSourceReport[];
  totals: ContextReportTotals;
  /** Present for a chat that has made a model request: the provider-counted
   *  input of its first request (input + cache read + cache write). It also
   *  covers what Polyth does not own: the harness's own prompt and tools, and
   *  the person's files, plugins and connectors. */
  measured?: { firstRequestTokens: number };
}

/** The profile that answers for a scope: the project's, else the harness's,
 *  else the Space's; an assignment naming a missing profile falls through. */
export function profileFor(
  policy: ContextPolicyDoc,
  scope: { projectId?: string; harnessId?: string },
): ContextProfile | undefined {
  const byId = (id: string | undefined): ContextProfile | undefined =>
    id && id !== FULL_PROFILE_ID ? policy.profiles.find((profile) => profile.id === id) : undefined;
  const assigned = [
    scope.projectId ? policy.assignments.projects[scope.projectId] : undefined,
    scope.harnessId ? policy.assignments.harnesses[scope.harnessId] : undefined,
    policy.assignments.space,
  ];
  for (const id of assigned) {
    if (id === FULL_PROFILE_ID) return undefined;
    const profile = byId(id);
    if (profile) return profile;
  }
  return undefined;
}

/** A profile's answer for one source; `undefined` when no rule covers it. */
export function ruleFor(profile: ContextProfile | undefined, source: ContextSourceRef): ContextSourceState | undefined {
  if (!profile) return undefined;
  return profile.rules[source.id] ?? profile.rules[`owner:${source.owner}`] ?? profile.rules[`kind:${source.kind}`];
}

/** Rough token count of model-visible text. Provider tokenizers differ; this
 *  is for comparing sources, not for billing. */
export const approxTokens = (chars: number): number => Math.ceil(chars / 4);
