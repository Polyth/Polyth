// The one tool an agent changes Polyth itself with. It looks before it asks:
// a wrong path, a wrong value or a change that is already made never reaches
// the person. What they allow is done as them, by their own request.
import type { AgentCapabilityContribution, JsonObject, RequestAs, SettingsAsk, SettingsChangeCard, ToolExecutionContext } from "@polyth/contracts";
import type { SettingsEdit } from "./change.ts";
import type { SettingsPerson } from "./source.ts";
import type { SettingsTree } from "./tree.ts";
import { invalid } from "./values.ts";

export const SETTINGS_TOOL_ID = "polyth.settings";
export const SETTINGS_TOOL_NAME = "polyth_settings";

interface SettingsToolDeps {
  tree: SettingsTree;
  /** Whoever the turn acts for; throws when it acts for nobody. */
  person(ctx: ToolExecutionContext): SettingsPerson;
  /** Shows the change and waits. `allowed` makes it, with the sign-in of the
   *  request that allowed it; what it throws leaves the card open. */
  ask(ctx: ToolExecutionContext, card: SettingsChangeCard, allowed: (request: RequestAs) => Promise<void>): Promise<"allow" | "deny">;
  /** For an agent's run with nobody there: keeps the request on its own card
   *  instead of waiting for an answer, and says what to tell the agent. */
  later(ctx: ToolExecutionContext, ask: SettingsAsk): string | undefined;
  /** What was asked for here is made, so no card kept before waits for it. */
  made(ctx: ToolExecutionContext, ask: SettingsAsk): void;
}

const isAction = (value: unknown): value is SettingsEdit["action"] => value === "set" || value === "add" || value === "remove";
export function createSettingsAgentTool({ tree, person, ask, later, made }: SettingsToolDeps): AgentCapabilityContribution {
  const change = async (edit: SettingsEdit, ctx: ToolExecutionContext): Promise<string> => {
    const actor = person(ctx);
    const card = await tree.plan(edit, actor);
    if (!card.rows.length) return `Nothing to change, it is already so.\n${await tree.read(edit.path, actor)}`;
    const { why: _, ...asked } = edit;
    const wanted: SettingsAsk = { ...asked, projectId: actor.projectId, card };
    const kept = later(ctx, wanted);
    if (kept) return kept;
    let outcome = "";
    const answer = await ask(ctx, card, async (request) => {
      try {
        outcome = await tree.apply(edit, { ...actor, request }, card);
        made(ctx, wanted);
      } catch (error) {
        // Another device or sign-in of theirs may do it: the card waits for it.
        if ((error as { code?: string }).code === "forbidden") throw error;
        outcome = `The person allowed it, but it was not saved: ${(error as Error).message}`;
      }
    });
    return answer === "allow" ? outcome : "The person declined. Leave it as it is, and do not ask again unless they bring it up.";
  };

  return {
    descriptor: {
      id: SETTINGS_TOOL_ID,
      kind: "tool",
      owner: "polyth",
      scope: "deployment",
      revision: "1",
      name: SETTINGS_TOOL_NAME,
      description: "The settings of Polyth, the app you and the person are talking in, and of its packages: look, buttons and panels, chat and message box, notifications, models, permissions, what agents may read. Use it whenever they want the app to look or work differently, and when something is turned off or not allowed for you; the project's files do not hold it. Never send them to Settings: ask here, and it is done once they press Allow. Start with find or read.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["action", "path"],
        properties: {
          action: { type: "string", enum: ["find", "read", "set", "add", "remove"], description: "find settings by words; read an area or a setting; set a value; add or remove one entry of a list. The person allows each change on a card." },
          path: { type: "string", maxLength: 300, description: "A path such as area or area/setting, as find and read print it; \"\" lists the areas. For find: a few English words." },
          value: { type: "string", description: "set, add, remove: the value or the entry, as text or JSON. For several settings of one page: an object, with the page as path." },
          why: { type: "string", maxLength: 300, description: "Leave it out when they asked for this very change. Else one short sentence to them, in their language: what it gives them." },
        },
      },
      // Reading is free and every change asks by itself, with the change shown.
      trust: "pure",
      mutating: false,
    },
    autoApprove: () => true,
    async execute(input: JsonObject, ctx) {
      const { action, value } = input;
      const path = typeof input.path === "string" ? input.path : "";
      if (action === "find") return { output: await tree.find(path, person(ctx)) };
      if (action === "read") return { output: await tree.read(path, person(ctx)) };
      if (!isAction(action)) throw invalid("action must be find, read, set, add or remove");
      return {
        output: await change({
          action,
          path,
          ...(value === undefined ? {} : { value }),
          ...(typeof input.why === "string" ? { why: input.why } : {}),
        }, ctx),
      };
    },
  };
}
