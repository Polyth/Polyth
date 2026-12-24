// What fills the context window, in groups a person can read. Claude Code
// counts each row with Anthropic's token-count API, which is free; an endpoint
// that cannot count makes it send a billed model request instead. So the count
// is asked for only where Anthropic itself has been seen to answer.
import type { AccountInfo, SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { CONTEXT_GROUPS, type ContextBreakdown, type ContextGroup } from "@polyth/contracts";

type Rows = SDKControlGetContextUsageResponse["categories"];
const GROUP_OF: Partial<Record<NonNullable<Rows[number]["id"]>, ContextGroup>> = {
    system_prompt: "instructions",
    mcp_instructions: "instructions",
    system_tools: "tools",
    mcp_tools: "tools",
    custom_agents: "tools",
    memory_files: "memory",
    skills: "memory",
};

/** The kinds of attached text inside the `messages` row, by what they are. Any
 *  other kind stays unnamed. */
const ATTACHED: Readonly<Record<string, ContextGroup>> = {
    file: "files",
    directory: "files",
    edited_text_file: "files",
    pdf_reference: "files",
    deferred_tools_delta: "tools",
    instructions: "instructions",
    hook_success: "instructions",
    hook_additional_context: "instructions",
};
/** Attached texts that a row of their own already counts. */
const COUNTED_ELSEWHERE: ReadonlySet<string> = new Set(["prompt_snapshot", "skill_listing", "mcp_instructions_delta"]);
/** The parts are estimated by length; numbers and non-Latin text really take up
 *  to about twice as much. A larger gap has another cause and stays unnamed. */
const MAX_UNDERESTIMATE = 2;

/** Sign-ins that only a claude.ai subscription uses. */
const SUBSCRIPTION_TOKENS: ReadonlySet<string> = new Set(["claude.ai", "CLAUDE_CODE_OAUTH_TOKEN"]);
const ANTHROPIC_HOST = "api.anthropic.com";

/** True when this launch's requests go to an address of its own. */
export const usesCustomEndpoint = (env: Readonly<Record<string, string | undefined>>): boolean => {
    const address = env.ANTHROPIC_BASE_URL?.trim();
    if (!address) return false;
    return !URL.canParse(address) || new URL(address).host !== ANTHROPIC_HOST;
};

/** Whether counting is sure to stay free. Every fact is one Claude Code already
 *  reported: who answers, the kind of sign-in (its name, never the credential),
 *  and the subscription limits only Anthropic's own answers carry. Those catch an
 *  address set in Claude's settings, which this launch cannot see. Anything
 *  unknown means no. */
export function countsWithoutBilling(facts: {
    account: AccountInfo | undefined;
    customEndpoint: boolean;
    subscriptionLimitsSeen: boolean;
}): boolean {
    const { account } = facts;
    if (facts.customEndpoint || !facts.subscriptionLimitsSeen || account?.apiProvider !== "firstParty") return false;
    if (account.apiKeySource && account.apiKeySource !== "none") return false;
    const token = account.tokenSource && account.tokenSource !== "none" ? account.tokenSource : undefined;
    return token ? SUBSCRIPTION_TOKENS.has(token) : Boolean(account.subscriptionType);
}

const count = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

/** Counts and group ids only: names, paths and texts of the answer stay here.
 *  Whatever Claude Code does not attribute is `other`, so the groups always add
 *  up to the total. Undefined when the answer names no row at all. */
export function groupClaudeContext(usage: SDKControlGetContextUsageResponse): ContextBreakdown | undefined {
    if (!Array.isArray(usage?.categories) || !Number.isFinite(usage.totalTokens)) return undefined;
    const groups = Object.fromEntries(CONTEXT_GROUPS.map((group) => [group, 0])) as Record<ContextGroup, number>;
    let attributed = 0;
    for (const row of usage.categories) {
        if (row.kind !== "used") continue;
        const tokens = count(row.tokens);
        if (row.id === "messages") {
            const parts = usage.messageBreakdown;
            const named: Partial<Record<ContextGroup, number>> = {
                files: count(parts?.toolCallTokens) + count(parts?.toolResultTokens),
                conversation: count(parts?.assistantMessageTokens) + count(parts?.userMessageTokens),
            };
            let unnamed = count(parts?.unattributedTokens);
            for (const { name, tokens: size } of parts?.attachmentsByType ?? []) {
                const group = Object.hasOwn(ATTACHED, name) ? ATTACHED[name] : undefined;
                if (group) named[group] = (named[group] ?? 0) + count(size);
                else if (!COUNTED_ELSEWHERE.has(name)) unnamed += count(size);
            }
            // The row is counted, its parts are estimated: what was said and read
            // grows to what the start-up texts leave of the row.
            const content = named.files! + named.conversation!;
            const start = (named.tools ?? 0) + (named.instructions ?? 0);
            const growth = content ? Math.min(MAX_UNDERESTIMATE, Math.max(1, (tokens - start - unnamed) / content)) : 1;
            named.files! *= growth;
            named.conversation! *= growth;
            const share = Math.min(1, tokens / Math.max(1, content * growth + start));
            let left = tokens;
            for (const [group, size] of Object.entries(named) as Array<[ContextGroup, number]>) {
                const shown = Math.min(left, Math.round(size * share));
                groups[group] += shown;
                left -= shown;
            }
        } else {
            const group = row.id && GROUP_OF[row.id];
            if (group) groups[group] += tokens;
        }
    }
    for (const group of CONTEXT_GROUPS) attributed += groups[group];
    if (!attributed) return undefined;
    const used = usage.categories.reduce((sum, row) => sum + (row.kind === "used" ? count(row.tokens) : 0), 0);
    const totalTokens = Math.max(count(usage.totalTokens), used);
    groups.other = totalTokens - attributed;
    return { totalTokens, groups };
}

/** One count at a time, kept until `clear`. A caller that waited too long gives
 *  up, but the request it started is still the one the next caller waits for. */
export function createContextBreakdownCache(ask: () => Promise<ContextBreakdown | undefined>, timeoutMs: number) {
    let current: Promise<ContextBreakdown | undefined> | undefined;
    return {
        clear(): void { current = undefined; },
        async read(): Promise<ContextBreakdown | undefined> {
            if (!current) {
                const flight = ask().catch(() => undefined).then((answer) => {
                    // A failure is not an answer: the next open may ask again.
                    if (!answer && current === flight) current = undefined;
                    return answer;
                });
                current = flight;
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
            try { return await Promise.race([current, late]); }
            finally { clearTimeout(timer); }
        },
    };
}
