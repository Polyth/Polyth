// Package work added to each project's status mark (`host.sessions.
// contributeProjectStatus`). A package that presents its own sessions
// elsewhere (`claimListing`, e.g. the Agents package) keeps them out of the
// navigator's session counts and reports them here in its own terms, so the
// rail tile and the tree row still show that its work runs, waits or has a
// result. The navigator adds these counts to its chats' (Sidebar.tsx).
import { useSyncExternalStore } from "react";
import type { ProjectStatusContribution, ProjectStatusSource } from "@polyth/web-sdk";

const sources = new Map<symbol, { source: ProjectStatusSource; off: () => void }>();
const listeners = new Set<() => void>();
let snapshot: ReadonlyMap<string, ProjectStatusContribution> = new Map();

const KEYS = ["working", "permissions", "questions", "failed", "results"] as const;

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function rebuild(): void {
  const merged = new Map<string, Record<(typeof KEYS)[number], number>>();
  for (const { source } of sources.values()) {
    let read: ReadonlyMap<string, ProjectStatusContribution>;
    try {
      read = source.read();
    } catch (error) {
      console.warn("project status source failed", error);
      continue;
    }
    for (const [projectId, part] of read) {
      const into = merged.get(projectId) ?? { working: 0, permissions: 0, questions: 0, failed: 0, results: 0 };
      for (const key of KEYS) into[key] += count(part[key]);
      merged.set(projectId, into);
    }
  }
  snapshot = merged;
  for (const listener of [...listeners]) listener();
}

export function registerProjectStatusSource(source: ProjectStatusSource): () => void {
  const id = Symbol("project-status-source");
  const off = source.subscribe(rebuild);
  sources.set(id, { source, off });
  rebuild();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    sources.get(id)?.off();
    sources.delete(id);
    rebuild();
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const read = (): ReadonlyMap<string, ProjectStatusContribution> => snapshot;

/** Every source's counts, summed per project id. */
export function useProjectStatusContributions(): ReadonlyMap<string, ProjectStatusContribution> {
  return useSyncExternalStore(subscribe, read, read);
}
