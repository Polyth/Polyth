// Agent tools whose card only the person whose turn it is may answer: never a
// subagent's parent, never another member of a shared chat, never a standing
// "always" rule. A Credential Vault run resolves that person's secrets; a
// global-instructions change rewrites what every agent on the installation is
// told; a settings change is made as that person. The last two also skip every
// automatic answer (allow rules, Auto-approve, Full access); a Vault run
// follows its keys' levels instead.
import { VAULT_RUN_TOOL_ID } from "@polyth/credential-vault";
import { BEHAVIOR_UPDATE_TOOL_ID } from "../behaviorTools.ts";
import { SETTINGS_TOOL_ID } from "../settingsTree/tool.ts";

const LABELS: Record<string, string> = {
  [VAULT_RUN_TOOL_ID]: "a Credential Vault run",
  [BEHAVIOR_UPDATE_TOOL_ID]: "a change to global instructions",
  [SETTINGS_TOOL_ID]: "a change to Polyth's settings",
};

/** The person-approved tool a permission's patterns name, if any. */
export function personApprovedToolOf(patterns: unknown): string | undefined {
  if (!Array.isArray(patterns)) return undefined;
  return patterns.find((pattern): pattern is string => typeof pattern === "string" && Object.hasOwn(LABELS, pattern));
}

/** "a Credential Vault run stays with a person to approve", and so on. */
export const personApprovedToolError = (toolId: string): Error =>
  Object.assign(new Error(`${LABELS[toolId] ?? "this request"} stays with a person to approve`), { code: "forbidden" });

export const personApprovedToolLabel = (toolId: string): string => LABELS[toolId] ?? "this request";

/** No automatic answer of any kind, allow rules included: a person decides. */
export const alwaysAsksPerson = (toolId: string): boolean => toolId === BEHAVIOR_UPDATE_TOOL_ID || toolId === SETTINGS_TOOL_ID;
