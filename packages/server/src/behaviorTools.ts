// Global instructions from inside a chat, in any harness. An agent can read
// the text every agent gets and, when the instance owner asks, add, remove or
// replace one rule in their own part of it. The text is deployment-wide, so a
// change is never automatic: the owner whose turn it is approves each one on a
// card that shows the whole change (see sessions/personApprovedTools.ts).
import type { AgentCapabilityContribution, JsonObject, ToolExecutionContext } from "@polyth/contracts";
import type { BehaviorService } from "./behavior.ts";

export const BEHAVIOR_READ_TOOL_ID = "polyth.behavior-read";
export const BEHAVIOR_UPDATE_TOOL_ID = "polyth.behavior-update";
export const BEHAVIOR_READ_TOOL_NAME = "polyth_behavior";
export const BEHAVIOR_UPDATE_TOOL_NAME = "polyth_behavior_update";

/** One card line holds `key: value` within the preview's 200 characters. */
const CARD_CHUNK = 180;
/** The preview shows six lines; the tool id takes the first. */
const CARD_LINES = 5;
/** Lines each part of a change may use, so nothing on the card is clipped. */
const LIMITS = {
  add: { text: CARD_LINES },
  remove: { text: CARD_LINES },
  replace: { find: 2, text: 3 },
} as const;
type BehaviorChange = keyof typeof LIMITS;

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** What the card shows: one line, newlines drawn as ↵. */
const shown = (text: string): string => text.replace(/\r?\n/g, " ↵ ");
const chunks = (text: string): string[] => {
  const line = shown(text);
  const out: string[] = [];
  for (let at = 0; at < line.length; at += CARD_CHUNK) out.push(line.slice(at, at + CARD_CHUNK));
  return out;
};

const changeOf = (value: unknown): BehaviorChange => {
  if (value === "add" || value === "remove" || value === "replace") return value;
  throw fail("invalid-input", "action must be add, remove or replace");
};

const partOf = (input: JsonObject, field: "text" | "find", lines: number): string => {
  const value = input[field];
  if (typeof value !== "string" || !value.trim()) throw fail("invalid-input", `${field} is required`);
  const text = value.trim();
  if (chunks(text).length > lines) {
    throw fail("invalid-input", `${field} is too long for the approval card (at most about ${lines * CARD_CHUNK} characters); split it into smaller changes`);
  }
  return text;
};

/** The approval card's lines for a change: every character of the rule, in
 *  as many lines as it needs, so the person approves exactly what is saved.
 *  Never throws; an input execute() would refuse still gets a bounded card. */
export function behaviorUpdateApprovalMetadata(input: JsonObject): JsonObject {
  const action = typeof input.action === "string" ? input.action : "";
  const lines: Array<[string, string]> = [];
  const add = (label: string, value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return;
    chunks(value.trim()).forEach((chunk, index) => lines.push([index ? `${label} (${index + 1})` : label, chunk]));
  };
  if (action === "replace") {
    add("replace", input.find);
    add("with", input.text);
  } else {
    add(action === "remove" ? "remove" : "add", input.text);
  }
  return Object.fromEntries(lines.slice(0, CARD_LINES));
}

/** The person's text with one change applied. */
export function applyBehaviorChange(current: string, input: JsonObject): string {
  const action = changeOf(input.action);
  const once = (needle: string) => {
    const at = current.indexOf(needle);
    if (at < 0) throw fail("invalid-input", "that text is not in the global instructions; read them and quote it exactly");
    if (current.indexOf(needle, at + 1) >= 0) throw fail("invalid-input", "that text appears more than once; quote more of it");
    return at;
  };
  const tidy = (text: string) => {
    const trimmed = text.replace(/\n{3,}/g, "\n\n").trim();
    return trimmed ? `${trimmed}\n` : "";
  };
  if (action === "add") {
    const text = partOf(input, "text", LIMITS.add.text);
    return tidy(current.trim() ? `${current.trimEnd()}\n\n${text}` : text);
  }
  if (action === "remove") {
    const text = partOf(input, "text", LIMITS.remove.text);
    const at = once(text);
    return tidy(current.slice(0, at) + current.slice(at + text.length));
  }
  const find = partOf(input, "find", LIMITS.replace.find);
  const text = partOf(input, "text", LIMITS.replace.text);
  const at = once(find);
  return tidy(current.slice(0, at) + text + current.slice(at + find.length));
}

interface BehaviorToolDeps {
  behavior: Pick<BehaviorService, "get" | "put" | "sections">;
  /** Whether this person may change installation-wide state. Taken from
   *  server state (the turn's actor and the grant's Space), never input. */
  isInstanceOwner(userId: string, spaceId: string | undefined): boolean;
}

export function createBehaviorAgentTools(deps: BehaviorToolDeps): AgentCapabilityContribution[] {
  const read = async () => {
    const [state, sections] = await Promise.all([deps.behavior.get(), deps.behavior.sections()]);
    const others = sections.filter((section) => section.id !== "custom").map((section) => section.title);
    return {
      output: [
        `Global instructions, the owner's part (revision ${state.revision}):`,
        state.text.trim() || "(empty)",
        "",
        `Every agent also gets these parts, which Polyth and packages own and this tool cannot change: ${others.join("; ") || "none"}.`,
      ].join("\n"),
      metadata: { revision: state.revision },
    };
  };

  const update = async (input: JsonObject, ctx: ToolExecutionContext) => {
    // Deployment-wide text: only the instance owner's own turn may change it.
    const actor = ctx.actorUserId;
    if (!actor) throw fail("forbidden", "Changing global instructions acts for a person; this turn acts for no one");
    if (!deps.isInstanceOwner(actor, ctx.spaceId)) {
      throw fail("forbidden", "Only the instance owner can change global instructions; a rule for this project belongs in its AGENTS.md");
    }
    const current = await deps.behavior.get();
    const next = applyBehaviorChange(current.text, input);
    if (next === current.text) return { output: "Nothing changed." };
    const saved = await deps.behavior.put(next, current.revision);
    return {
      output: "Saved to global instructions. Every agent in every project and harness gets it, as with a change in Settings → Global instructions.",
      metadata: { revision: saved.revision },
    };
  };

  return [
    {
      descriptor: {
        id: BEHAVIOR_READ_TOOL_ID,
        kind: "tool",
        owner: "polyth",
        scope: "deployment",
        revision: "1",
        name: BEHAVIOR_READ_TOOL_NAME,
        description: "Read Polyth's global instructions: the rules every agent gets in every project and harness (Settings → Global instructions). Shows the owner's editable text with its revision and names the parts Polyth and packages add.",
        inputSchema: { type: "object", additionalProperties: false, properties: {} },
        trust: "workspace",
        mutating: false,
      },
      autoApprove: () => true,
      execute: read,
    },
    {
      descriptor: {
        id: BEHAVIOR_UPDATE_TOOL_ID,
        kind: "tool",
        owner: "polyth",
        scope: "deployment",
        revision: "1",
        name: BEHAVIOR_UPDATE_TOOL_NAME,
        description: "Change Polyth's global instructions, the rules every agent gets in every project and harness; use only when the person asks for a rule for all projects. Only the instance owner can, and they approve every change on a card. add: append text as a new rule. remove: delete text quoted exactly from polyth_behavior. replace: swap find (quoted exactly) for text. Keep a rule short; one change per call. A rule for one project belongs in its AGENTS.md instead.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["action", "text"],
          properties: {
            action: { type: "string", enum: ["add", "remove", "replace"] },
            text: { type: "string", maxLength: 1000, description: "add: the new rule. remove: the exact text to delete. replace: the new text." },
            find: { type: "string", maxLength: 400, description: "replace: the exact text to swap out." },
          },
        },
        trust: "workspace",
        mutating: true,
      },
      // No auto-approval, and the approval policy never answers it either.
      execute: update,
    },
  ];
}
