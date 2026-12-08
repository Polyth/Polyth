// What the page shows for one profile: each source's state and cost under that
// profile, grouped by the package that owns it. Pure, so it is tested without a
// browser and stays in step with the server's `ruleFor`.
import type { ContextSourceReport, ContextSourceState } from "@polyth/plugins";
import { FULL_PROFILE_ID, MAX_PROFILES, ruleFor, type ContextPolicyDoc, type ContextProfile } from "../src/types.ts";

export interface SourceCost {
  /** Characters in the first prompt. */
  chars: number;
  /** Characters loaded only on demand. */
  deferredChars: number;
  /** Characters the profile keeps out. */
  savedChars: number;
}

export interface SourceView {
  source: ContextSourceReport;
  state: ContextSourceState;
  cost: SourceCost;
}

export interface OwnerGroup extends SourceCost {
  owner: string;
  views: SourceView[];
  /** The one state every changeable source shares, else `mixed`. */
  state: ContextSourceState | "mixed";
  /** Nothing in the group can be changed. */
  locked: boolean;
  /** At least one source can be lazy. */
  lazy: boolean;
}

/** The state a profile gives a source, with the server's own rules applied:
 *  a locked source is on, and only an agent tool can be lazy. */
export function stateIn(profile: ContextProfile | undefined, source: ContextSourceReport): ContextSourceState {
  if (source.locked) return "on";
  const rule = ruleFor(profile, source) ?? "on";
  return rule === "lazy" && !source.lazy ? "on" : rule;
}

/** What a source costs in a given state. The report sizes a source in the
 *  state the server has it in now; a tool's full size is the two together. */
export function sourceCost(source: ContextSourceReport, state: ContextSourceState): SourceCost {
  if (source.lazy) {
    const full = source.chars + source.deferredChars;
    if (state === "off") return { chars: 0, deferredChars: 0, savedChars: full };
    if (state === "on") return { chars: full, deferredChars: 0, savedChars: 0 };
    // A lazy tool costs its name in the stand-in's description.
    const listed = Math.min(full, source.title.length + 2);
    return { chars: listed, deferredChars: full - listed, savedChars: 0 };
  }
  if (state === "off") return { chars: 0, deferredChars: 0, savedChars: source.chars };
  return { chars: source.chars, deferredChars: source.deferredChars, savedChars: 0 };
}

const sum = (costs: readonly SourceCost[]): SourceCost => costs.reduce<SourceCost>((total, cost) => ({
  chars: total.chars + cost.chars,
  deferredChars: total.deferredChars + cost.deferredChars,
  savedChars: total.savedChars + cost.savedChars,
}), { chars: 0, deferredChars: 0, savedChars: 0 });

/** Sources by owner, largest first; the person's own text and the server's
 *  sections lead, since they are in every chat. */
export function groupByOwner(sources: readonly ContextSourceReport[], profile: ContextProfile | undefined): OwnerGroup[] {
  const byOwner = new Map<string, SourceView[]>();
  for (const source of sources) {
    const state = stateIn(profile, source);
    const views = byOwner.get(source.owner) ?? [];
    views.push({ source, state, cost: sourceCost(source, state) });
    byOwner.set(source.owner, views);
  }
  const weight = (group: OwnerGroup): number => group.chars + group.deferredChars + group.savedChars;
  const lead = (owner: string): number => owner === "person" ? 0 : owner === "polyth" ? 1 : 2;
  return [...byOwner.entries()].map(([owner, views]): OwnerGroup => {
    const open = views.filter((view) => !view.source.locked);
    const states = new Set(open.map((view) => view.state));
    views.sort((a, b) => (b.source.chars + b.source.deferredChars) - (a.source.chars + a.source.deferredChars)
      || a.source.title.localeCompare(b.source.title));
    return {
      owner,
      views,
      ...sum(views.map((view) => view.cost)),
      state: states.size === 1 ? [...states][0]! : open.length ? "mixed" : "on",
      locked: open.length === 0,
      lazy: open.some((view) => view.source.lazy),
    };
  }).sort((a, b) => lead(a.owner) - lead(b.owner) || weight(b) - weight(a) || a.owner.localeCompare(b.owner));
}

export const totalCost = (groups: readonly OwnerGroup[]): SourceCost => sum(groups);

/** One source's rule. A rule that only repeats what the owner or kind rule
 *  already says is dropped, so profiles stay short. */
export function withSourceRule(profile: ContextProfile, source: ContextSourceReport, state: ContextSourceState): ContextProfile {
  const { [source.id]: _own, ...rest } = profile.rules;
  const inherited = ruleFor({ ...profile, rules: rest }, source) ?? "on";
  return { ...profile, rules: inherited === state ? rest : { ...rest, [source.id]: state } };
}

/** One rule for everything a package owns; its sources' own rules go. */
export function withOwnerRule(
  profile: ContextProfile,
  owner: string,
  sources: readonly ContextSourceReport[],
  state: ContextSourceState,
): ContextProfile {
  const own = new Set(sources.filter((source) => source.owner === owner).map((source) => source.id));
  const rules = Object.fromEntries(Object.entries(profile.rules).filter(([key]) => !own.has(key)));
  return { ...profile, rules: { ...rules, [`owner:${owner}`]: state } };
}

/** A new profile that starts as a copy of `from`. */
export function addProfile(policy: ContextPolicyDoc, name: string, from?: ContextProfile): { policy: ContextPolicyDoc; id: string } | undefined {
  if (policy.profiles.length >= MAX_PROFILES) return undefined;
  const taken = new Set([FULL_PROFILE_ID, ...policy.profiles.map((profile) => profile.id)]);
  let index = policy.profiles.length + 1;
  while (taken.has(`profile-${index}`)) index += 1;
  const id = `profile-${index}`;
  return { id, policy: { ...policy, profiles: [...policy.profiles, { id, name, rules: { ...(from?.rules ?? {}) } }] } };
}

export function replaceProfile(policy: ContextPolicyDoc, next: ContextProfile): ContextPolicyDoc {
  return { ...policy, profiles: policy.profiles.map((profile) => profile.id === next.id ? next : profile) };
}

/** Removing a profile returns every scope that used it to the one above. */
export function removeProfile(policy: ContextPolicyDoc, id: string): ContextPolicyDoc {
  const without = (map: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(map).filter(([, profile]) => profile !== id));
  return {
    ...policy,
    profiles: policy.profiles.filter((profile) => profile.id !== id),
    assignments: {
      space: policy.assignments.space === id ? FULL_PROFILE_ID : policy.assignments.space,
      projects: without(policy.assignments.projects),
      harnesses: without(policy.assignments.harnesses),
    },
  };
}

/** Assign a profile to one project or harness; `""` returns it to the scope above. */
export function withAssignment(
  policy: ContextPolicyDoc,
  kind: "projects" | "harnesses",
  id: string,
  profileId: string,
): ContextPolicyDoc {
  const { [id]: _previous, ...rest } = policy.assignments[kind];
  return { ...policy, assignments: { ...policy.assignments, [kind]: profileId ? { ...rest, [id]: profileId } : rest } };
}
