// The Space's context policy on disk: one JSON file in the package's own
// Space directory, cached so the policy can answer synchronously.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteSync } from "@polyth/plugins";
import type { ContextSourceState } from "@polyth/plugins";
import {
  DEFAULT_POLICY,
  EMPTY_POLICY,
  FULL_PROFILE_ID,
  MAX_ASSIGNMENTS,
  MAX_PROFILES,
  MAX_RULES,
  PROFILE_ID_RE,
  type ContextPolicyDoc,
  type ContextProfile,
} from "./types.ts";

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code });
};

const STATES: readonly ContextSourceState[] = ["on", "lazy", "off"];
const KEY_RE = /^[\x21-\x7e]{1,200}$/;

const record = (value: unknown, what: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("invalid-input", `${what} must be an object`);
  return value as Record<string, unknown>;
};

const profileOf = (value: unknown): ContextProfile => {
  const input = record(value, "a profile");
  const id = input.id;
  if (typeof id !== "string" || !PROFILE_ID_RE.test(id) || id === FULL_PROFILE_ID) {
    fail("invalid-input", "a profile id is lowercase letters, digits and dashes, and is not \"full\"");
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 60) fail("invalid-input", "a profile needs a name of at most 60 characters");
  const entries = Object.entries(record(input.rules ?? {}, "profile rules"));
  if (entries.length > MAX_RULES) fail("invalid-input", `a profile holds at most ${MAX_RULES} rules`);
  const rules: Record<string, ContextSourceState> = {};
  for (const [key, state] of entries) {
    if (!KEY_RE.test(key)) fail("invalid-input", "a rule key is a source id, owner:<package> or kind:<kind>");
    if (!STATES.includes(state as ContextSourceState)) fail("invalid-input", "a rule is on, lazy or off");
    rules[key] = state as ContextSourceState;
  }
  return { id: id as string, name, rules };
};

const assignmentsOf = (value: unknown, what: string, known: ReadonlySet<string>): Record<string, string> => {
  const entries = Object.entries(record(value ?? {}, what));
  if (entries.length > MAX_ASSIGNMENTS) fail("invalid-input", `${what} hold at most ${MAX_ASSIGNMENTS} entries`);
  const out: Record<string, string> = {};
  for (const [key, profile] of entries) {
    if (!KEY_RE.test(key)) fail("invalid-input", `${what} are keyed by id`);
    if (typeof profile !== "string" || !known.has(profile)) fail("invalid-input", `${what} name a profile that does not exist`);
    out[key] = profile as string;
  }
  return out;
};

/** A client's policy, checked and reduced to the stored shape. */
export function normalizePolicy(value: unknown): Omit<ContextPolicyDoc, "revision"> {
  const input = record(value, "the policy");
  const list = input.profiles ?? [];
  if (!Array.isArray(list) || list.length > MAX_PROFILES) fail("invalid-input", `a Space holds at most ${MAX_PROFILES} profiles`);
  const profiles = (list as unknown[]).map(profileOf);
  const known = new Set([FULL_PROFILE_ID, ...profiles.map((profile) => profile.id)]);
  if (known.size !== profiles.length + 1) fail("invalid-input", "profile ids must be unique");
  const subagentStart = input.subagentStart ?? "short";
  if (subagentStart !== "short" && subagentStart !== "full") fail("invalid-input", "subagents start short or full");
  const assignments = record(input.assignments ?? {}, "assignments");
  const space = assignments.space ?? FULL_PROFILE_ID;
  if (typeof space !== "string" || !known.has(space)) fail("invalid-input", "the Space names a profile that does not exist");
  return {
    profiles,
    assignments: {
      space: space as string,
      projects: assignmentsOf(assignments.projects, "project assignments", known),
      harnesses: assignmentsOf(assignments.harnesses, "harness assignments", known),
    },
    // The default is left out of the file.
    ...(subagentStart === "full" ? { subagentStart: "full" as const } : {}),
  };
}

export interface ContextPolicyStore {
  /** Never throws: an unreadable file reads as the empty policy. */
  read(spaceId: string): ContextPolicyDoc;
  save(spaceId: string, policy: unknown, expectedRevision: unknown): ContextPolicyDoc;
  /** Whether any Space read so far changes what chats get without a policy. */
  filtering(): boolean;
}

export function createContextPolicyStore(dirOf: (spaceId: string) => string): ContextPolicyStore {
  const cache = new Map<string, ContextPolicyDoc>();
  const fileOf = (spaceId: string): string => join(dirOf(spaceId), "policy.json");
  const load = (spaceId: string): ContextPolicyDoc => {
    try {
      const stored = JSON.parse(readFileSync(fileOf(spaceId), "utf8")) as { revision?: unknown };
      const revision = Number.isSafeInteger(stored.revision) && (stored.revision as number) >= 0 ? stored.revision as number : 0;
      return { revision, ...normalizePolicy(stored) };
    } catch (error) {
      // A Space that never saved a policy gets the default one.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_POLICY;
      // A damaged file must not cost every chat its context: read as empty.
      console.error("[polyth] context policy unreadable; everything stays on", error);
      return EMPTY_POLICY;
    }
  };
  const read = (spaceId: string): ContextPolicyDoc => {
    let policy = cache.get(spaceId);
    if (!policy) {
      policy = load(spaceId);
      cache.set(spaceId, policy);
    }
    return policy;
  };
  return {
    read,
    save(spaceId, input, expectedRevision) {
      const current = read(spaceId);
      if (expectedRevision !== current.revision) fail("conflict", "the context policy changed since you loaded it");
      const next: ContextPolicyDoc = { revision: current.revision + 1, ...normalizePolicy(input) };
      mkdirSync(dirOf(spaceId), { recursive: true });
      atomicWriteSync(fileOf(spaceId), `${JSON.stringify(next, null, 2)}\n`);
      cache.set(spaceId, next);
      return next;
    },
    filtering: () => [...cache.values()].some((policy) =>
      policy.subagentStart === "full" || policy.profiles.some((profile) => Object.values(profile.rules).some((state) => state !== "on"))),
  };
}
