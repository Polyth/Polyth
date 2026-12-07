// Space preferences for one Claude Code harness: whether Claude predicts the
// next prompt, and whether its own skills are inherited. Polyth owns these;
// Claude's native settings files are never edited.
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HarnessContext, HarnessControlDescriptor, JsonValue } from "@polyth/contracts";
import type {
    HarnessNativePluginManager,
    HarnessNativeSkillDto,
    HarnessNativeSkillListDto,
    HarnessNativeSkillManager,
} from "@polyth/contracts/capability-installations";
import {
    applyNativeSkillPolicy,
    locateNativeSkill,
    readNativeSkillPolicy,
    scanSkillFolder,
    updateNativeSkillPolicy,
} from "@polyth/harness-runtime/native-skills";
import { atomicWrite } from "@polyth/plugins";
import { DEFAULT_CLAUDE_LAUNCH_PREFERENCES, type ClaudeLaunchPreferences } from "./index.ts";

const PROMPT_SUGGESTIONS_CONTROL = "prompt-suggestions";
const CLAUDE_AI_CONNECTORS_CONTROL = "claude-ai-connectors";

/** On a local single-user Polyth the host's Claude Code skills are the
 * person's own, so a Space that never chose inherits them (muted ones
 * excepted). Shared deployments never inherit (`nativeSkillsUnsupported`). */
export const INHERIT_SKILLS_BY_DEFAULT = true;

interface ClaudePreferenceFiles {
    /** Directory of this harness's preference files in the request's Space,
     * or undefined when there is no local Space. */
    dir(context: HarnessContext): string | undefined;
}

/** Native skills reach a Space only on the single-operator local profile:
 * shared-server Spaces never inherit capabilities from the host's HOME. */
export const nativeSkillsUnsupported = (context: HarnessContext): string | undefined =>
    context.remote ? "Claude Code skills are only read on this host"
        : !context.space || context.space.deployment !== "local-trusted"
            ? "Inheriting Claude Code's own skills is available on a local, single-user Polyth only"
            : undefined;

interface StoredPreferences {
    promptSuggestions: boolean;
    claudeAiConnectors: boolean;
}

/** Both toggles default to on; a missing or damaged file reads as the defaults. */
async function readPreferences(file: string): Promise<StoredPreferences> {
    try {
        const value = JSON.parse(await readFile(file, "utf8")) as { promptSuggestions?: unknown; claudeAiConnectors?: unknown } | null;
        return { promptSuggestions: value?.promptSuggestions !== false, claudeAiConnectors: value?.claudeAiConnectors !== false };
    }
    catch {
        return { promptSuggestions: DEFAULT_CLAUDE_LAUNCH_PREFERENCES.promptSuggestions, claudeAiConnectors: true };
    }
}

function claudeAiConnectorsControl(enabled: boolean): HarnessControlDescriptor {
    return {
        id: CLAUDE_AI_CONNECTORS_CONTROL,
        label: "claude.ai connectors",
        description: "Claude Code loads the connectors of the signed-in claude.ai account and lists all of their tools in every chat. Turn this off to keep them out of Polyth chats; MCP servers set up in Polyth are not affected.",
        kind: "toggle",
        scope: "harness",
        placement: "harness-settings",
        applySemantics: "new-session-only",
        danger: "none",
        available: true,
        value: enabled,
    };
}

function promptSuggestionsControl(enabled: boolean): HarnessControlDescriptor {
    return {
        id: PROMPT_SUGGESTIONS_CONTROL,
        label: "Prompt suggestions",
        description: "After each reply Claude Code predicts what you might ask next. Press Tab in an empty composer to use it. Suggestions reuse the reply's prompt cache.",
        kind: "toggle",
        scope: "harness",
        placement: "harness-settings",
        applySemantics: "new-session-only",
        danger: "none",
        available: true,
        value: enabled,
    };
}

export function createClaudePreferences(options: {
    harnessId: string;
    files: ClaudePreferenceFiles;
    /** The account's Claude configuration directory. */
    configDir(): string;
    plugins: HarnessNativePluginManager & { pluginRoot?(pluginId: string): string | undefined };
}) {
    const file = (context: HarnessContext, name: string): string | undefined => {
        const dir = options.files.dir(context);
        return dir ? join(dir, name) : undefined;
    };
    const suggestionsFile = (context: HarnessContext) => file(context, "preferences.json");
    const skillsFile = (context: HarnessContext) => file(context, "native-skills.json");

    const stored = async (context: HarnessContext): Promise<StoredPreferences> => {
        const path = suggestionsFile(context);
        return path ? readPreferences(path) : { promptSuggestions: DEFAULT_CLAUDE_LAUNCH_PREFERENCES.promptSuggestions, claudeAiConnectors: true };
    };
    const promptSuggestions = async (context: HarnessContext): Promise<boolean> => (await stored(context)).promptSuggestions;

    const discover = async (context: HarnessContext): Promise<Omit<HarnessNativeSkillDto, "enabled">[]> => {
        const project = context.projectId && context.projectId !== "__default__"
            ? await scanSkillFolder(join(context.cwd, ".claude", "skills"), "project")
            : [];
        const user = await scanSkillFolder(join(options.configDir(), "skills"), "user");
        // Skills of plugins that are installed and turned on in Claude itself.
        const plugin: Omit<HarnessNativeSkillDto, "enabled">[] = [];
        try {
            const list = await options.plugins.list(context);
            for (const row of list.plugins) {
                if (row.enabled !== true) continue;
                // Read from the plugin's own folder when Polyth knows it, which
                // gives each skill its description and lets it be copied.
                const root = options.plugins.pluginRoot?.(row.id);
                const scanned = root
                    ? await scanSkillFolder(join(root, "skills"), "plugin", { prefix: `${row.name}:`, plugin: row.id })
                    : [];
                const known = new Set(scanned.map((skill) => skill.name));
                plugin.push(...scanned);
                const skills = row.components?.find((component) => component.kind === "skill");
                for (const name of skills?.names ?? []) {
                    if (!known.has(`${row.name}:${name}`)) plugin.push({ name: `${row.name}:${name}`, source: "plugin", plugin: row.id, noFolder: true });
                }
            }
        }
        catch {
            // Plugin skills are optional discovery; folder skills still list.
        }
        return [...project, ...user, ...plugin];
    };

    const skills: HarnessNativeSkillManager = {
        async locate(context, name) {
            if (nativeSkillsUnsupported(context)) return undefined;
            const split = name.indexOf(":");
            if (split > 0) {
                const list = await options.plugins.list(context).catch(() => undefined);
                const row = list?.plugins.find((candidate) => candidate.name === name.slice(0, split) && candidate.enabled === true);
                const root = row ? options.plugins.pluginRoot?.(row.id) : undefined;
                return root ? locateNativeSkill([{ root: join(root, "skills"), source: "plugin" }], name.slice(split + 1)) : undefined;
            }
            return locateNativeSkill([
                ...(context.projectId && context.projectId !== "__default__"
                    ? [{ root: join(context.cwd, ".claude", "skills"), source: "project" as const }]
                    : []),
                { root: join(options.configDir(), "skills"), source: "user" as const },
            ], name);
        },
        async list(context): Promise<HarnessNativeSkillListDto> {
            const unsupported = nativeSkillsUnsupported(context);
            const path = skillsFile(context);
            const policy = path && !unsupported ? await readNativeSkillPolicy(path, INHERIT_SKILLS_BY_DEFAULT) : { inherit: false, muted: [] };
            return {
                harnessId: options.harnessId,
                inherit: policy.inherit,
                skills: unsupported ? [] : applyNativeSkillPolicy(await discover(context), policy),
                supported: !unsupported,
                ...(unsupported ? { unsupportedReason: unsupported } : {}),
                applies: "next-session",
                checkedAt: Date.now(),
            };
        },
        async update(context, patch) {
            const unsupported = nativeSkillsUnsupported(context);
            if (unsupported) throw Object.assign(new Error(unsupported), { code: "unsupported" });
            const path = skillsFile(context);
            if (!path) throw Object.assign(new Error("Local Space context required"), { code: "unsupported" });
            await updateNativeSkillPolicy(path, patch, INHERIT_SKILLS_BY_DEFAULT);
            return skills.list(context);
        },
    };

    return {
        skills,
        promptSuggestions,
        async controls(context: HarnessContext): Promise<HarnessControlDescriptor[]> {
            if (!suggestionsFile(context)) return [];
            const current = await stored(context);
            return [promptSuggestionsControl(current.promptSuggestions), claudeAiConnectorsControl(current.claudeAiConnectors)];
        },
        async applyControl(context: HarnessContext, controlId: string, value: JsonValue): Promise<void> {
            if (controlId !== PROMPT_SUGGESTIONS_CONTROL && controlId !== CLAUDE_AI_CONNECTORS_CONTROL) {
                throw Object.assign(new Error(`Unsupported Claude Code control: ${controlId}`), { code: "unsupported" });
            }
            if (typeof value !== "boolean") {
                const label = controlId === PROMPT_SUGGESTIONS_CONTROL ? "Prompt suggestions" : "claude.ai connectors";
                throw Object.assign(new Error(`${label} must be on or off`), { code: "invalid-control" });
            }
            const path = suggestionsFile(context);
            if (!path) throw Object.assign(new Error("Local Space context required"), { code: "unsupported" });
            // One file holds both toggles: write the other one back unchanged.
            const next = { ...await stored(context), [controlId === PROMPT_SUGGESTIONS_CONTROL ? "promptSuggestions" : "claudeAiConnectors"]: value };
            await mkdir(dirname(path), { recursive: true });
            await atomicWrite(path, `${JSON.stringify({ version: 1, ...next }, null, 2)}\n`, 0o600);
        },
        /** Everything one native launch needs, read fresh for each query. */
        async launch(context: HarnessContext): Promise<ClaudeLaunchPreferences> {
            const unsupported = nativeSkillsUnsupported(context);
            const path = skillsFile(context);
            const policy = path && !unsupported ? await readNativeSkillPolicy(path, INHERIT_SKILLS_BY_DEFAULT) : { inherit: false, muted: [] };
            const current = await stored(context);
            return {
                promptSuggestions: current.promptSuggestions,
                inheritSkills: policy.inherit,
                mutedSkills: policy.muted,
                claudeAiConnectors: current.claudeAiConnectors,
            };
        },
    };
}

/** Claude's configuration directory for an account (`CLAUDE_CONFIG_DIR`) or
 * the user's own `~/.claude`. */
export const claudeConfigDir = (accountDir?: string): string =>
    accountDir || process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
