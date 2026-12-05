// Session kinds (`host.sessions.registerKind`). A package that starts chats
// of its own kind (Creative Studio's videos) gives them a purpose, an icon and
// a surface. Unlike a profile's `sessionPurpose` lane, a kind keeps its chats
// in the ordinary session lists: the row shows the kind's icon, and opening
// the chat presents the kind's surface over it (profileNavigation.ts).
//
// The owner is remembered with the profile purposes, so a disabled package's
// chats leave the lists and its cleanup offer finds them (packageSessions.ts).
import { useSyncExternalStore } from "react";
import type { SessionKindDefinition } from "@polyth/web-sdk";
import { rememberPurpose } from "./workbench/profiles.ts";

const kinds = new Map<string, SessionKindDefinition>();
const listeners = new Set<() => void>();
let snapshot: ReadonlyMap<string, SessionKindDefinition> = new Map();

function publish(): void {
  snapshot = new Map(kinds);
  for (const listener of [...listeners]) listener();
}

/** Register (or replace by purpose). Returns an identity-based unregister. */
export function registerSessionKind(definition: SessionKindDefinition): () => void {
  const purpose = definition.purpose.trim();
  if (!purpose || !definition.surface.trim()) return () => {};
  const kind: SessionKindDefinition = { ...definition, purpose };
  rememberPurpose(purpose, kind.ownerPackageId);
  kinds.set(purpose, kind);
  publish();
  return () => {
    if (kinds.get(purpose) !== kind) return;
    kinds.delete(purpose);
    publish();
  };
}

/** The live kind of a session purpose; undefined for ordinary chats. */
export function sessionKindOf(purpose: string | undefined): SessionKindDefinition | undefined {
  return purpose ? snapshot.get(purpose) : undefined;
}

/** Live kinds by purpose; a stable object between changes. */
export function sessionKinds(): ReadonlyMap<string, SessionKindDefinition> {
  return snapshot;
}

export function subscribeSessionKinds(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The live kind of a session purpose, re-rendering when kinds change. */
export function useSessionKind(purpose: string | undefined): SessionKindDefinition | undefined {
  const live = useSyncExternalStore(subscribeSessionKinds, sessionKinds, sessionKinds);
  return purpose ? live.get(purpose) : undefined;
}

/** Test seam. */
export function resetSessionKindsForTest(): void {
  kinds.clear();
  publish();
}
