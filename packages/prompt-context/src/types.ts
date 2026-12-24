// Shared by the server entry and the widgets: types and pure rule resolution
// only. Nothing here may import a Node API.
import type { ContextSourceRef, ContextSourceReport, ContextSourceState } from "@polyth/plugins";

export const CONTEXT_PACKAGE_ID = "prompt-context";
export const CONTEXT_POLICY_PATH = "/api/prompt-context/policy";
export const CONTEXT_REPORT_PATH = "/api/prompt-context/report";
/** One chat's own switches: `GET ?sessionId=`, `PUT {sessionId, tools, skills}`. */
export const CONTEXT_CHAT_PATH = "/api/prompt-context/chat";

/** At most this many switches of each kind per chat. */
export const MAX_CHAT_OFF = 256;

/** What one chat keeps out on top of its profile. A chat can only take
 *  things away: what the Space's profile leaves out stays out. */
export interface ChatOverrides {
  /** Package ids whose agent tools this chat does not get. */
  tools: string[];
  /** Skill source ids this chat does not get. */
  skills: string[];
}

export const NO_CHAT_OVERRIDES: ChatOverrides = { tools: [], skills: [] };

/** A chat's answer for one source; `undefined` when the chat has no switch for it. */
export function chatRule(overrides: ChatOverrides | undefined, source: ContextSourceRef): ContextSourceState | undefined {
  if (!overrides) return undefined;
  if (source.kind === "tool" && overrides.tools.includes(source.owner)) return "off";
  if (source.kind === "skill" && overrides.skills.includes(source.id)) return "off";
  return undefined;
}

/** One package's agent tools in one chat. */
export interface ChatToolGroup {
  owner: string;
  /** Tool names, as the model sees them. */
  tools: string[];
  on: boolean;
  /** The Space's profile leaves every tool of this package out. */
  heldBySpace: boolean;
}

export interface ChatSkillRow {
  id: string;
  /** The skill's own name. */
  name: string;
  /** Its display title (the name when it has none). */
  title: string;
  /** A managed skill: `/<name>` in the composer invokes it. */
  slash: boolean;
  description?: string;
  on: boolean;
  heldBySpace: boolean;
}

export interface ChatSourcesView {
  sessionId: string;
  tools: ChatToolGroup[];
  skills: ChatSkillRow[];
  /** Whether the caller may change this chat's switches. */
  canEdit: boolean;
  /** Whether the switches reach this chat: false while its harness runs one
   *  runtime for several chats (its tools are minted per runtime). */
  perChat: boolean;
}

export interface ChatOverridesSaveRequest {
  sessionId: string;
  tools: string[];
  skills: string[];
}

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
  /** Subagents (`scope.worker`) start without the text that only serves a
   *  person's chat. Absent is that default; `full` starts them like any chat. */
  subagentStart?: "full";
}

export const EMPTY_POLICY: ContextPolicyDoc = {
  revision: 0,
  profiles: [],
  assignments: { space: FULL_PROFILE_ID, projects: {}, harnesses: {} },
};

export const ON_DEMAND_PROFILE_ID = "tools-on-demand";

/** Harnesses that send every tool schema with every request and defer none.
 *  Claude Code defers MCP tool schemas natively, and Codex defers them through
 *  its own `tool_search` (a captured first request carries no `tools` array),
 *  so both stay on `full`. Account harnesses (`pi-<account>`) reach their base
 *  harness's assignment through `harnessAssignment`. */
export const NON_DEFERRING_HARNESS_IDS: readonly string[] = [
  "opencode", "pi", "omp", "grok", "deepseek", "vibe", "copilot", "commandcode", "hermes", "cursor", "antigravity",
];

/** The policy of a Space that has not saved one. The harnesses above send
 *  every tool schema with every request, so Polyth's ~70 package tools alone
 *  cost about 27k tokens per request there: minutes of prefill on a local
 *  model, a context that is full before the chat starts, and on Pi a
 *  65k-token first request. They therefore start on a profile that keeps
 *  everyday tools and loads the rest through `polyth_more_tools`. It is an
 *  ordinary profile, so the Space can edit or unassign it. */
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
      // Rarely needed members of the owners above: reachable through
      // `polyth_more_tools`, but they do not ride on every request. The
      // vault keeps its request tool on: the credential boundary names it.
      "harness-runtime.peer-observations": "lazy",
      "harness-runtime.project-mcp": "lazy",
      "memory.memory_feedback": "lazy",
      "memory.memory_search_projects": "lazy",
      "memory.memory_get_project": "lazy",
      "secure-safe.credential-vault-list": "lazy",
      "secure-safe.credential-vault-run": "lazy",
    },
  }],
  assignments: {
    space: FULL_PROFILE_ID,
    projects: {},
    harnesses: Object.fromEntries(NON_DEFERRING_HARNESS_IDS.map((id) => [id, ON_DEMAND_PROFILE_ID])),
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

/** A harness's assignment: its own id's, else the nearest base harness's. An
 *  account harness is `<base>-<account>` (`pi-work`, `antigravity-iryna`), so
 *  dropping trailing `-` segments finds the base. An id with its own
 *  assignment never falls back. */
export function harnessAssignment(policy: ContextPolicyDoc, harnessId: string | undefined): string | undefined {
  for (let id = harnessId; id; id = id.includes("-") ? id.slice(0, id.lastIndexOf("-")) : undefined) {
    const assigned = Object.hasOwn(policy.assignments.harnesses, id) ? policy.assignments.harnesses[id] : undefined;
    if (assigned !== undefined) return assigned;
  }
  return undefined;
}

/** The profile that answers for a scope: the project's, else the harness's (or its base harness's),
 *  else the Space's; an assignment naming a missing profile falls through. */
export function profileFor(
  policy: ContextPolicyDoc,
  scope: { projectId?: string; harnessId?: string },
): ContextProfile | undefined {
  const byId = (id: string | undefined): ContextProfile | undefined =>
    id && id !== FULL_PROFILE_ID ? policy.profiles.find((profile) => profile.id === id) : undefined;
  const assigned = [
    scope.projectId ? policy.assignments.projects[scope.projectId] : undefined,
    harnessAssignment(policy, scope.harnessId),
    policy.assignments.space,
  ];
  for (const id of assigned) {
    if (id === FULL_PROFILE_ID) return undefined;
    const profile = byId(id);
    if (profile) return profile;
  }
  return undefined;
}

/** The key of the rule that answers for a source, most specific first. */
export const ruleKeyFor = (profile: ContextProfile, source: ContextSourceRef): ContextRuleKey | undefined =>
  [source.id, `owner:${source.owner}`, `kind:${source.kind}`].find((key) => profile.rules[key] !== undefined);

/** A profile's answer for one source; `undefined` when no rule covers it. */
export function ruleFor(profile: ContextProfile | undefined, source: ContextSourceRef): ContextSourceState | undefined {
  const key = profile && ruleKeyFor(profile, source);
  return key === undefined ? undefined : profile!.rules[key];
}

/** Rough token count of model-visible text. Provider tokenizers differ; this
 *  is for comparing sources, not for billing. */
export const approxTokens = (chars: number): number => Math.ceil(chars / 4);
