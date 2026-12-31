import type { HookCallbackMatcher, HookEvent, HookInput, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { claudeStepHook, type ClaudeCliVersion } from "./discovery.ts";

type Hooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>;

/** Adds what arrived for the chat while it worked (`take`) to the running turn,
 *  after each of its steps. Claude Code cannot be steered; a hook's
 *  `additionalContext` is how text reaches the model between two requests. */
export function withTurnNotices(
    hooks: Hooks | undefined,
    version: ClaudeCliVersion | undefined,
    take: () => Promise<string | undefined>,
): Hooks {
    const event = claudeStepHook(version);
    const afterStep = async (input: HookInput): Promise<HookJSONOutput> => {
        // A native helper's step: the notices are for the chat itself.
        if ("agent_id" in input && input.agent_id) return {};
        const text = await take().catch((error: unknown) => {
            console.warn(`[polyth] waiting notices were not added to a Claude turn: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        });
        return text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : {};
    };
    return { ...hooks, [event]: [...(hooks?.[event] ?? []), { hooks: [afterStep] }] };
}
