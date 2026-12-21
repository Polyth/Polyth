// One chat's own switches: which packages' tools and which skills it keeps
// out. One JSON file per Space in the package's own directory, cached so the
// policy can answer synchronously.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteSync } from "@polyth/plugins";
import type { ContextSourceReport } from "@polyth/plugins";
import {
  MAX_CHAT_OFF,
  ruleFor,
  type ChatOverrides,
  type ChatSkillRow,
  type ChatToolGroup,
  type ContextProfile,
} from "./types.ts";

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code });
};

/** Chats a Space remembers switches for; the longest untouched go first. */
export const MAX_CHATS = 2000;
const ID_RE = /^[\x21-\x7e]{1,200}$/;

const idList = (value: unknown, what: string): string[] => {
  if (!Array.isArray(value)) fail("invalid-input", `${what} must be a list`);
  const list = value as unknown[];
  if (list.length > MAX_CHAT_OFF) fail("invalid-input", `a chat turns off at most ${MAX_CHAT_OFF} ${what}`);
  for (const id of list) if (typeof id !== "string" || !ID_RE.test(id)) fail("invalid-input", `${what} are listed by id`);
  return [...new Set(list as string[])].sort();
};

/** A client's switches, checked and reduced to the stored shape. */
export function normalizeChatOverrides(input: { tools?: unknown; skills?: unknown }): ChatOverrides {
  return { tools: idList(input.tools ?? [], "tools"), skills: idList(input.skills ?? [], "skills") };
}

interface StoredChat extends ChatOverrides {
  /** Last change, ms since epoch: the eviction order. */
  at: number;
}

export interface ChatOverridesStore {
  /** Never throws: an unreadable file reads as no switches. */
  read(spaceId: string, sessionId: string): ChatOverrides | undefined;
  save(spaceId: string, sessionId: string, overrides: ChatOverrides): ChatOverrides;
  /** Whether any chat read so far keeps something out. */
  filtering(): boolean;
}

export function createChatOverridesStore(
  dirOf: (spaceId: string) => string,
  now: () => number = Date.now,
  maxChats = MAX_CHATS,
): ChatOverridesStore {
  const cache = new Map<string, Map<string, StoredChat>>();
  const fileOf = (spaceId: string): string => join(dirOf(spaceId), "chats.json");
  const load = (spaceId: string): Map<string, StoredChat> => {
    const chats = new Map<string, StoredChat>();
    try {
      const stored = JSON.parse(readFileSync(fileOf(spaceId), "utf8")) as { chats?: Record<string, unknown> };
      for (const [sessionId, value] of Object.entries(stored.chats ?? {})) {
        if (!ID_RE.test(sessionId) || !value || typeof value !== "object") continue;
        try {
          const chat = value as { tools?: unknown; skills?: unknown; at?: unknown };
          const overrides = normalizeChatOverrides(chat);
          const at = typeof chat.at === "number" && Number.isFinite(chat.at) ? chat.at : 0;
          chats.set(sessionId, { ...overrides, at });
        } catch {
          // One damaged chat must not cost the others their switches.
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // A damaged file must not cost a chat its tools: everything stays on.
        console.error("[polyth] chat context switches unreadable; every chat gets everything", error);
      }
    }
    return chats;
  };
  const chatsOf = (spaceId: string): Map<string, StoredChat> => {
    let chats = cache.get(spaceId);
    if (!chats) {
      chats = load(spaceId);
      cache.set(spaceId, chats);
    }
    return chats;
  };
  return {
    read(spaceId, sessionId) {
      const chat = chatsOf(spaceId).get(sessionId);
      return chat ? { tools: chat.tools, skills: chat.skills } : undefined;
    },
    save(spaceId, sessionId, input) {
      if (!ID_RE.test(sessionId)) fail("invalid-input", "a chat is named by its id");
      const overrides = normalizeChatOverrides(input);
      const next = new Map(chatsOf(spaceId));
      next.delete(sessionId);
      if (overrides.tools.length || overrides.skills.length) next.set(sessionId, { ...overrides, at: now() });
      while (next.size > maxChats) {
        let oldest: string | undefined;
        let oldestAt = Infinity;
        for (const [id, chat] of next) if (chat.at < oldestAt) { oldest = id; oldestAt = chat.at; }
        next.delete(oldest!);
      }
      mkdirSync(dirOf(spaceId), { recursive: true });
      atomicWriteSync(fileOf(spaceId), `${JSON.stringify({ chats: Object.fromEntries(next) }, null, 2)}\n`);
      cache.set(spaceId, next);
      return overrides;
    },
    filtering: () => [...cache.values()].some((chats) => chats.size > 0),
  };
}

/** A chat's switchable sources: agent tools by package, skills one by one.
 *  Locked sources (the server's own tools, MCP servers) have no switch here. */
export function chatSourceRows(
  sources: readonly ContextSourceReport[],
  profile: ContextProfile | undefined,
  overrides: ChatOverrides | undefined,
): { tools: ChatToolGroup[]; skills: ChatSkillRow[] } {
  const groups = new Map<string, { tools: string[]; held: boolean }>();
  const skills: ChatSkillRow[] = [];
  for (const source of sources) {
    if (source.locked) continue;
    const held = ruleFor(profile, source) === "off";
    if (source.kind === "tool") {
      const group = groups.get(source.owner) ?? { tools: [], held: true };
      group.tools.push(source.title);
      group.held &&= held;
      groups.set(source.owner, group);
    } else if (source.kind === "skill") {
      skills.push({
        id: source.id,
        name: source.name ?? source.title,
        title: source.title,
        // Managed skills (the Skills page's) are the ones the composer's `/` runs.
        slash: source.owner === "commands",
        ...(source.description ? { description: source.description } : {}),
        on: !held && !overrides?.skills.includes(source.id),
        heldBySpace: held,
      });
    }
  }
  const tools = [...groups.entries()].map(([owner, group]): ChatToolGroup => ({
    owner,
    tools: group.tools.toSorted(),
    on: !group.held && !overrides?.tools.includes(owner),
    heldBySpace: group.held,
  }));
  return {
    tools: tools.sort((a, b) => a.owner.localeCompare(b.owner)),
    skills: skills.sort((a, b) => a.title.localeCompare(b.title)),
  };
}
