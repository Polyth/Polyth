// Host side of `CONTEXT_SOURCES`: the one policy that may leave parts of
// Polyth's own first-prompt context out, and the sizes of those parts. The
// policy is consulted where the context is assembled (capability provisioning);
// this module only decides and measures, it never delivers anything.
import type { AgentCapabilityDescriptor, Disposable } from "@polyth/contracts";
import {
  ACCOUNT_CONNECTORS_SOURCE_ID,
  type ContextSourcePolicy,
  type ContextSourceRef,
  type ContextSourceReport,
  type ContextSourceScope,
  type ContextSourceState,
} from "@polyth/plugins";
import type { BehaviorSection } from "./behavior.ts";
import { workerLeavesOut } from "./delegatedWorker.ts";

type ToolDescriptor = Extract<AgentCapabilityDescriptor, { kind: "tool" }>;

/** The one agent tool that stands in for every lazy tool. Server-owned: it is
 *  not a registered contribution and no policy is asked about it. */
export const MORE_TOOLS_ID = "polyth.more-tools";
export const MORE_TOOLS_NAME = "polyth_more_tools";
export const READ_SKILL_ID = "polyth.skill-read";
export const READ_SKILL_NAME = "polyth_read_skill";

export const behaviorSourceId = (sectionId: string): string => `behavior:${sectionId}`;

const behaviorRef = (section: BehaviorSection): ContextSourceRef =>
  ({ id: behaviorSourceId(section.id), kind: "behavior", owner: section.owner });

/** A person's or Space's MCP server has its own switch in Settings → MCP, and
 *  `polyth`-owned capabilities are the server's own plumbing: neither is a
 *  policy's to remove. */
const capabilityLocked = (descriptor: AgentCapabilityDescriptor): boolean =>
  descriptor.kind === "mcp-server" || descriptor.owner === "polyth";

export interface ContextSourceStates {
  /** `on` or `off`; a locked section is always `on`. */
  section(section: BehaviorSection, scope: ContextSourceScope): ContextSourceState;
  /** `lazy` only for an agent tool. */
  capability(descriptor: AgentCapabilityDescriptor, scope: ContextSourceScope): ContextSourceState;
  /** Whether the harness may load its own connectors from the person's
   *  account. Only a delegated worker starts without them. */
  accountConnectors(scope: ContextSourceScope): boolean;
  /** Whether any policy is installed (without one only a delegated worker's
   *  set is filtered). */
  active(): boolean;
  setPolicy(owner: string, policy: ContextSourcePolicy): Disposable;
}

export function createContextSourceStates(
  log: (message: string, error?: unknown) => void = (message, error) => console.warn(message, error),
): ContextSourceStates {
  let installed: { owner: string; policy: ContextSourcePolicy } | undefined;
  let warned = false;
  // The policy's own answer wins, `on` included; without one a delegated
  // worker gets the shorter set and every other chat everything.
  const ask = (ref: ContextSourceRef, scope: ContextSourceScope): ContextSourceState =>
    answer(ref, scope) ?? (scope.worker && workerLeavesOut(ref) ? "off" : "on");
  const answer = (ref: ContextSourceRef, scope: ContextSourceScope): ContextSourceState | undefined => {
    if (!installed) return undefined;
    try {
      const state = installed.policy(ref, scope);
      return state === "off" || state === "lazy" || state === "on" ? state : undefined;
    } catch (error) {
      // Leaving context out is an optimization; a broken policy must not cost
      // a chat its instructions or tools.
      if (!warned) {
        warned = true;
        log("[polyth] context source policy failed; sources stay on", error);
      }
      return undefined;
    }
  };
  return {
    section(section, scope) {
      if (section.locked) return "on";
      return ask(behaviorRef(section), scope) === "off" ? "off" : "on";
    },
    capability(descriptor, scope) {
      if (capabilityLocked(descriptor)) return "on";
      const state = ask({ id: descriptor.id, kind: descriptor.kind, owner: descriptor.owner }, scope);
      return state === "lazy" && descriptor.kind !== "tool" ? "on" : state;
    },
    accountConnectors: (scope) => !scope.worker
      || ask({ id: ACCOUNT_CONNECTORS_SOURCE_ID, kind: "context", owner: "polyth" }, scope) !== "off",
    active: () => installed !== undefined,
    setPolicy(owner, policy) {
      if (installed) {
        throw Object.assign(new Error(`context source policy already set by ${installed.owner}`), { code: "conflict" });
      }
      const mine = { owner, policy };
      installed = mine;
      warned = false;
      return {
        dispose: () => {
          if (installed === mine) installed = undefined;
        },
      };
    },
  };
}

const firstSentence = (text: string): string => {
  const line = text.trim().split("\n", 1)[0] ?? "";
  const end = line.search(/[.!?](\s|$)/);
  const sentence = end > 0 ? line.slice(0, end + 1) : line;
  return sentence.length > 160 ? `${sentence.slice(0, 159)}…` : sentence;
};

/** The tool the model sees in place of `lazy`. Its description carries every
 *  lazy tool's name, so the model knows what exists without their schemas. */
export function moreToolsDescriptor(lazy: readonly ToolDescriptor[]): ToolDescriptor {
  // Grouped by the package that owns them: the package says what a terse
  // tool name is for (home-assistant: polyth_home) at a few words' cost.
  const byOwner = new Map<string, string[]>();
  for (const tool of lazy) byOwner.set(tool.owner, [...byOwner.get(tool.owner) ?? [], tool.name]);
  const names = [...byOwner].toSorted(([a], [b]) => a.localeCompare(b))
    .map(([owner, list]) => `${owner}: ${list.toSorted().join(", ")}`).join("; ");
  return {
    id: MORE_TOOLS_ID,
    kind: "tool",
    owner: "polyth",
    scope: "deployment",
    revision: "",
    name: MORE_TOOLS_NAME,
    description: `More Polyth tools, by package. They are not in your tool list (to keep the prompt small) `
      + `and run only through this tool, including when instructions name one: ${names}. `
      + `Action "describe" with a tool name returns its description and input schema; then action "call" `
      + `with the tool name and its arguments runs it. Action "list" gives every name with a one-line summary.`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["list", "describe", "call"] },
        tool: { type: "string", description: "Tool name, for describe and call." },
        arguments: { type: "object", description: "The tool's own arguments, for call." },
      },
    },
    // The stand-in itself changes nothing; the tool it calls is authorized as
    // itself, with its own trust class.
    trust: "pure",
    mutating: false,
  };
}

/** A skill a prompt-delivered harness reads by name instead of carrying it. */
export interface GrantedSkill { name: string; title: string; instructions: string }

/** The tool a prompt-delivered harness reads skill instructions with. It is
 *  server-owned (`polyth`), so a context policy can never make it lazy or off,
 *  and it answers only from the skills its grant carries. */
export function readSkillDescriptor(): ToolDescriptor {
  return {
    id: READ_SKILL_ID,
    kind: "tool",
    owner: "polyth",
    scope: "deployment",
    revision: "",
    name: READ_SKILL_NAME,
    description: "Reads the full instructions of a skill listed in your prompt, by its name.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: { name: { type: "string", description: "The skill's name, as listed in your prompt." } },
    },
    trust: "pure",
    mutating: false,
  };
}

export type ReadSkillResult = { ok: true; text: string } | { ok: false; message: string };

/** Answers one `polyth_read_skill` call from the skills a grant carries. */
export function readSkillRequest(skills: readonly GrantedSkill[], input: Record<string, unknown>): ReadSkillResult {
  const found = typeof input.name === "string" ? skills.find((skill) => skill.name === input.name) : undefined;
  if (!found) {
    return { ok: false, message: `skill not found; available: ${skills.map((skill) => skill.name).toSorted().join(", ") || "none"}` };
  }
  return { ok: true, text: `Skill: ${found.title}\n\n${found.instructions}` };
}

export type MoreToolsRequest =
  | { kind: "text"; text: string }
  | { kind: "call"; tool: ToolDescriptor; input: Record<string, unknown> }
  | { kind: "error"; message: string };

/** Reads one `polyth_more_tools` call against the tools a grant keeps lazy. */
export function readMoreToolsRequest(lazy: readonly ToolDescriptor[], input: Record<string, unknown>): MoreToolsRequest {
  const action = input.action;
  if (action === "list") {
    return { kind: "text", text: lazy.map((tool) => `${tool.name}: ${firstSentence(tool.description)}`).join("\n") };
  }
  if (action !== "describe" && action !== "call") {
    return { kind: "error", message: 'action must be "list", "describe" or "call"' };
  }
  const tool = lazy.find((item) => item.name === input.tool);
  if (!tool) {
    return { kind: "error", message: `no such tool; available: ${lazy.map((item) => item.name).toSorted().join(", ")}` };
  }
  if (action === "describe") {
    return {
      kind: "text",
      text: `${tool.name}\n\n${tool.description}\n\nInput schema:\n${JSON.stringify(tool.inputSchema, null, 2)}`,
    };
  }
  const args = input.arguments;
  if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) {
    return { kind: "error", message: "arguments must be an object" };
  }
  return { kind: "call", tool, input: (args ?? {}) as Record<string, unknown> };
}

const toolChars = (tool: ToolDescriptor): number =>
  tool.name.length + tool.description.length + JSON.stringify(tool.inputSchema).length;

/** How a harness receives a skill: `listed` keeps the body out of the prompt
 *  (the harness, or the model reading the skill's file, loads it on demand);
 *  `inline` carries the whole skill in the prompt text. */
export type SkillDelivery = "listed" | "inline";

/** Sizes and states of everything Polyth adds for one scope. `descriptors` is
 *  the scope's capability set before the policy (already narrowed to the
 *  harness when one is named). */
export function contextSourceReport(input: {
  sections: readonly BehaviorSection[];
  descriptors: readonly AgentCapabilityDescriptor[];
  scope: ContextSourceScope;
  states: Pick<ContextSourceStates, "section" | "capability">;
  skills: SkillDelivery;
}): ContextSourceReport[] {
  const report: ContextSourceReport[] = input.sections.map((section) => ({
    ...behaviorRef(section),
    title: section.title,
    chars: section.text.length,
    deferredChars: 0,
    locked: section.locked,
    lazy: false,
    state: input.states.section(section, input.scope),
  }));
  for (const descriptor of input.descriptors) {
    const base = {
      id: descriptor.id,
      kind: descriptor.kind,
      owner: descriptor.owner,
      locked: capabilityLocked(descriptor),
      lazy: descriptor.kind === "tool" && !capabilityLocked(descriptor),
      state: input.states.capability(descriptor, input.scope),
    };
    switch (descriptor.kind) {
      case "instruction":
        report.push({ ...base, title: descriptor.title ?? descriptor.id, chars: descriptor.text.length, deferredChars: 0 });
        break;
      case "context":
        report.push({ ...base, title: descriptor.title, chars: descriptor.title.length + descriptor.text.length, deferredChars: 0 });
        break;
      case "skill": {
        const listing = descriptor.name.length + descriptor.description.length;
        const body = descriptor.instructions.length;
        const inline = input.skills === "inline" && !descriptor.bundleDir;
        report.push({
          ...base,
          title: descriptor.title || descriptor.name,
          name: descriptor.name,
          ...(descriptor.description ? { description: firstSentence(descriptor.description) } : {}),
          chars: inline ? listing + body : listing,
          deferredChars: inline ? 0 : body,
        });
        break;
      }
      case "tool": {
        const full = toolChars(descriptor);
        // A lazy tool costs its name in the stand-in's description.
        const listed = descriptor.name.length + 2;
        report.push({
          ...base,
          title: descriptor.name,
          name: descriptor.name,
          ...(descriptor.description ? { description: firstSentence(descriptor.description) } : {}),
          chars: base.state === "lazy" ? listed : full,
          deferredChars: base.state === "lazy" ? full - listed : 0,
        });
        break;
      }
      case "mcp-server":
        // Retired names are deletions, not context. A live server's tools come
        // from the server itself; Polyth cannot size them.
        if (!descriptor.enabled) break;
        report.push({ ...base, title: descriptor.name, chars: 0, deferredChars: 0 });
        break;
      default:
        report.push({ ...base, title: descriptor.id, chars: 0, deferredChars: 0 });
    }
  }
  return report;
}
