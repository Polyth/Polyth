// Global behavior instructions. The server owns the canonical revisioned
// copy under its data directory. Harness projectors consume the decorated
// effective text; a failed target must not roll the canonical file back.
import { createHash } from "node:crypto";
import { DEFAULT_TOOL_SILENCE_MINUTES } from "@polyth/contracts";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { atomicWrite, type ServerBehaviorSectionRegistry } from "@polyth/plugins";
import { delegatedWorkerText } from "./delegatedWorker.ts";

interface BehaviorState {
  text: string;
  revision: string;
  pathLabel: string;
}

interface WorkspaceInstructionsPolicy {
  enabled: boolean;
}

/** One named part of the effective behavior text, in delivery order. */
export interface BehaviorSection {
  /** Stable within the text: `custom`, a server section, or a package's
   *  registration id. */
  id: string;
  /** `person` for the editable text, `polyth` for the server, else a package id. */
  owner: string;
  title: string;
  text: string;
  /** Server-owned default that nothing may leave out. */
  locked: boolean;
}

/** A section's own markdown heading, else `fallback`. */
export const behaviorSectionTitle = (text: string, fallback: string): string =>
  /^#{1,6}\s+(.+?)\s*$/m.exec(text)?.[1] ?? fallback;

/** Whose text it is; without one, the global text. */
export interface BehaviorAudience {
  /** States this Space's own silence limit instead of the default. */
  spaceId?: string;
  /** A delegated worker's text has one more section, which no other chat sees. */
  worker?: boolean;
  /** Named in a worker's section: its harness starts without them. */
  missingConnectors?: string;
}

export interface BehaviorService {
  get(): Promise<BehaviorState>;
  put(text: string, expectedRevision: string): Promise<BehaviorState>;
  subagentPolicy(): Promise<{ enabled: boolean }>;
  putSubagentPolicy(enabled: boolean): Promise<{ enabled: boolean }>;
  /** Whether workspace-root AGENTS.md is included in fresh runtime-leg prompts. */
  workspaceInstructionsPolicy(): Promise<WorkspaceInstructionsPolicy>;
  putWorkspaceInstructionsPolicy(enabled: boolean): Promise<WorkspaceInstructionsPolicy>;
  refresh(): Promise<void>;
  /** Current revision+digest for the model-visible instructions-applied event. */
  current(): Promise<{ revision: string; digest: string } | null>;
  /** Decorated model-visible text: the editable text, server-owned sections
   *  (credential boundary, package rules), the privacy default and, unless
   *  turned off, favorite-subagent routing. `keep` leaves sections out for
   *  one projection; a locked section stays whatever it answers. */
  effectiveText(keep?: (section: BehaviorSection) => boolean, audience?: BehaviorAudience): Promise<string>;
  /** The effective text's parts, unfiltered. */
  sections(audience?: BehaviorAudience): Promise<BehaviorSection[]>;
}

const MAX_BYTES = 256 * 1024;

export const behaviorRevision = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);

export const favoriteSubagentRoutingSection = `## Favorite delegated-agent routing (mandatory)

Before delegating work, evaluate the task and explicitly choose the best-fit model/harness, preferring the user's favorites: call the Polyth control tool with action agent.models once for a ranked shortlist of favorite and most-used harness/model pairs with live quota headroom, followed by every other model the enabled harnesses offer; skip BLOCKED or UNAVAILABLE rows, and pass the chosen harnessId and model to agent.spawn. When the favorites have nothing usable, or are too limited for the task and another listed model would clearly fit better, propose it and ask the user before spawning it. Delegation itself must use the Polyth control tool with action agent.spawn so the worker is a canonical child session; never use a harness-native Agent, Task, task, invoke_subagent, or equivalent spawn surface. Never create a delegated child that merely inherits the parent or default model. If no suitable model is available and the user picks none, do the work directly. If the chosen child stalls, errors, or returns unusable work, create a different canonical child with another favorite; do not repeatedly retry the same failed choice.

Hand over an outcome, not a list of steps: what must be true when the work is done, what you already know (paths, decisions, the person's own words that bind it), which files the child may change, what it decides itself and what it brings back to you, and the proof you expect (a command and its result, a screenshot, \`path:line\`). Name the person's language: the child ends its report with a \`Result:\` line in it, which they see in the progress of this work. Whoever made a change does not approve it: check the proof yourself, or give it to a child that did not write it. A child's own "done" is a claim.

Once your delegated children settle, answer the person ONCE with an integrated result: what is done, what you retried, and what needs them. Do not relay raw child reports. A child that fails or stalls gets one retry on a different favorite before you report it as failed. Questions only the person can answer belong in that single reply.`;

/** Server-owned default for every agent in every harness, Polyth Agents
 *  included: the person's identity stays private unless they directly allow
 *  one disclosure. Always part of the effective text; neither the editable
 *  text nor the subagent policy can remove it. */
export const privacyBehaviorSection = `## Privacy by default (mandatory)

Protect the user's privacy and anonymity. Without their direct permission for that specific disclosure, never put their email addresses, real name, usernames or account IDs, phone number, location, or device, host and network details (including home-directory paths that contain their name) into anything that leaves this machine or could later be published: commits and their author, co-author and sign-off lines, pull requests, issues, comments, package and licence metadata, web forms, search queries, posts, messages, and logs, screenshots or files you share. Never do anything that identifies them or links a pseudonymous identity to who they are. Do not fill such details in yourself from a harness account field or a global config; use the project's configured identity or a neutral placeholder, and redact them from what you share. Permission covers only the item and place the user named. Normal local work with their data is unaffected. If a task seems to need such a detail, leave it out and ask.`;

/** Server-owned default for every agent in every harness: harness prompts
 *  (Claude Code's AskUserQuestion wording) push choices into prose, which
 *  loses Polyth's question card. Kept to one line: it rides every prompt. */
export const questionsBehaviorSection = `## Questions

When the person must choose (options, risky or irreversible step), ask with your question tool (AskUserQuestion, question), not in prose. They may see only the card, perhaps hours later: say what the question is about and why it comes up, and in each answer what changes if they pick it.`;

/** Server-owned default for every agent in every harness: another chat is
 *  named by the link the chat view draws as its live title
 *  (`sessionMentionToken`), not by an id nobody can read or open. */
export const chatLinksBehaviorSection = `## Links to chats

When you tell the person about a Polyth chat (session), name it by a link they can open: \`[@Title](polyth://session/<full session id>)\`. It shows as the chat's current title. Never name one by a bare or shortened id or by its \`polyth/isolate/…\` branch.`;

/** Server-owned default for every agent in every harness: the tool watchdog
 *  stops a call that shows no output, so long work must run in the background. */
export const longRunningWorkBehavior = (minutes: number): string => `## Long-running commands

Polyth may stop a tool call after ${minutes} minutes, and on most harnesses it cannot see a command's output while it runs. Start commands expected to run longer in the background (the harness's own background option, or \`nohup … > file 2>&1 &\`) and check on them; never wait on them blindly.`;
export const longRunningWorkBehaviorSection = longRunningWorkBehavior(DEFAULT_TOOL_SILENCE_MINUTES);

/** Server-owned default for every agent in every harness: Polyth's tools are
 *  also a shell command in a local chat (`polyth-tools`, agentToolsMcp.mjs). */
export const shellToolsBehaviorSection = `## Polyth tools from the shell

In a chat on this machine, every Polyth tool (in your list or behind polyth_more_tools) also runs from your shell, under this chat's own permissions: \`polyth-tools list\`, \`polyth-tools describe <tool>\`, \`polyth-tools call <tool> '<json arguments>'\`. Use it when a tool you need is not in your tool list. If it says the tools are not available in this shell, they are not.`;

/** Server-owned default for every agent in every harness: where a rule for
 *  every project goes (`polyth_behavior_update`, behaviorTools.ts). */
export const globalRulesBehaviorSection = `## Rules for every project

When the person asks for a rule or preference that every agent should follow in every project, add it to Polyth's global instructions with polyth_behavior_update (read them first with polyth_behavior). Only the instance owner can, and they approve each change. A rule for one project belongs in that project's AGENTS.md; do not put an all-projects rule into project files or memory instead.`;

export function createBehaviorService(opts: {
  file: string;
  policyFile?: string;
  /** Fired after canonical persistence. Projector failure must not roll the file back. */
  onChanged?: () => Promise<void>;
  /** Server- and package-owned sections placed after the editable text at
   *  apply/digest time; never exposed as editable behavior text. */
  sections?(): BehaviorSection[];
  /** A Space's silence limit (Settings → Permissions). */
  toolSilenceMinutes?(spaceId: string): number;
}): BehaviorService {
  mkdirSync(dirname(opts.file), { recursive: true });

  const readText = async (): Promise<string> => {
    try {
      return await readFile(opts.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw err;
    }
  };

  const pathLabel = "global behavior";
  const readPolicy = async (): Promise<{ enabled: boolean; workspaceInstructionsEnabled: boolean }> => {
    if (!opts.policyFile) return { enabled: false, workspaceInstructionsEnabled: false };
    try {
      const value = JSON.parse(await readFile(opts.policyFile, "utf8")) as {
        enabled?: unknown;
        workspaceInstructionsEnabled?: unknown;
      };
      return {
        enabled: value.enabled !== false,
        // This setting was added after the original policy file. Preserve the
        // safe default for existing files that do not carry it.
        workspaceInstructionsEnabled: value.workspaceInstructionsEnabled === true,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { enabled: true, workspaceInstructionsEnabled: false };
      }
      throw err;
    }
  };
  const writePolicy = async (policy: { enabled: boolean; workspaceInstructionsEnabled: boolean }): Promise<void> => {
    if (!opts.policyFile) return;
    await atomicWrite(opts.policyFile, `${JSON.stringify(policy, null, 2)}\n`);
  };
  const serverSection = (id: string, text: string, locked = false): BehaviorSection =>
    ({ id, owner: "polyth", title: behaviorSectionTitle(text, id), text, locked });
  const sectionsOf = async (text: string, audience: BehaviorAudience = {}): Promise<BehaviorSection[]> => {
    const sections: BehaviorSection[] = [
      { id: "custom", owner: "person", title: "Your global behavior text", text: text.trimEnd(), locked: false },
      ...(opts.sections?.() ?? []),
      serverSection("privacy", privacyBehaviorSection, true),
      serverSection("questions", questionsBehaviorSection),
      serverSection("chat-links", chatLinksBehaviorSection),
      serverSection("long-running", longRunningWorkBehavior(
        (audience.spaceId && opts.toolSilenceMinutes?.(audience.spaceId)) || DEFAULT_TOOL_SILENCE_MINUTES)),
      serverSection("shell-tools", shellToolsBehaviorSection),
      serverSection("global-rules", globalRulesBehaviorSection),
    ];
    if ((await readPolicy()).enabled) sections.push(serverSection("delegation-routing", favoriteSubagentRoutingSection));
    if (audience.worker) sections.push(serverSection("delegated-worker", delegatedWorkerText(audience.missingConnectors)));
    return sections.filter((section) => section.text);
  };
  const effective = async (text: string, keep?: (section: BehaviorSection) => boolean, audience?: BehaviorAudience): Promise<string> => {
    const sections = (await sectionsOf(text, audience)).filter((section) => section.locked || !keep || keep(section));
    return `${sections.map((section) => section.text).join("\n\n")}\n`;
  };
  const apply = async (): Promise<void> => {
    try {
      await opts.onChanged?.();
    } catch {
      // Canonical desired state is not hostage to a projector.
    }
  };

  // Every write reads, checks and replaces one file. One at a time, so two
  // saves cannot both pass the same revision check or drop each other's toggle.
  let writes: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const result = writes.then(work, work);
    writes = result.catch(() => {});
    return result;
  };

  return {
    async get(): Promise<BehaviorState> {
      const text = await readText();
      return { text, revision: behaviorRevision(text), pathLabel };
    },

    async put(text: string, expectedRevision: string): Promise<BehaviorState> {
      if (typeof text !== "string") {
        throw Object.assign(new Error("behavior text must be a string"), { code: "invalid-input" });
      }
      if (Buffer.byteLength(text, "utf8") > MAX_BYTES) {
        throw Object.assign(new Error("behavior text exceeds 256 KiB"), { code: "invalid-input" });
      }
      await exclusive(async () => {
        if (expectedRevision !== behaviorRevision(await readText())) {
          throw Object.assign(new Error("behavior text changed since you loaded it"), { code: "conflict" });
        }
        await atomicWrite(opts.file, text);
      });
      await apply();
      return { text, revision: behaviorRevision(text), pathLabel };
    },

    subagentPolicy: async () => ({ enabled: (await readPolicy()).enabled }),

    async putSubagentPolicy(enabled: boolean): Promise<{ enabled: boolean }> {
      await exclusive(async () => {
        const current = await readPolicy();
        await writePolicy({ enabled, workspaceInstructionsEnabled: current.workspaceInstructionsEnabled });
      });
      await apply();
      return { enabled };
    },

    workspaceInstructionsPolicy: async () => ({
      enabled: (await readPolicy()).workspaceInstructionsEnabled,
    }),

    async putWorkspaceInstructionsPolicy(enabled: boolean): Promise<WorkspaceInstructionsPolicy> {
      await exclusive(async () => {
        const current = await readPolicy();
        await writePolicy({ enabled: current.enabled, workspaceInstructionsEnabled: enabled });
      });
      // This setting is consumed at session admission; changing it does not
      // require reprovisioning any already-running harness.
      return { enabled };
    },

    refresh: apply,
    effectiveText: async (keep, audience) => effective(await readText(), keep, audience),
    sections: async (audience) => sectionsOf(await readText(), audience),

    async current(): Promise<{ revision: string; digest: string } | null> {
      const text = await effective(await readText());
      if (!text.trim()) return null;
      const digest = createHash("sha256").update(text, "utf8").digest("hex");
      return { revision: digest.slice(0, 12), digest };
    },
  };
}

/** Host side of `SERVER_BEHAVIOR_SECTIONS`: package sections in id order. A
 *  throwing section drops only itself, never the global behavior text. */
export function createBehaviorSectionRegistry(): {
  registry(changed: () => Promise<void>): ServerBehaviorSectionRegistry;
  sections(): BehaviorSection[];
} {
  const sections = new Map<string, () => string>();
  return {
    registry: (changed) => ({
      register(id, section) {
        if (sections.has(id)) {
          throw Object.assign(new Error(`behavior section already registered: ${id}`), { code: "conflict" });
        }
        sections.set(id, section);
        return {
          dispose: () => {
            if (sections.get(id) === section) sections.delete(id);
          },
        };
      },
      changed,
    }),
    sections: () => [...sections.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .flatMap(([id, section]) => {
        try {
          const text = section().trim();
          return text ? [{ id, owner: id, title: behaviorSectionTitle(text, id), text, locked: false }] : [];
        } catch (error) {
          console.error(`[polyth] behavior section failed: ${id}`, error);
          return [];
        }
      }),
  };
}
