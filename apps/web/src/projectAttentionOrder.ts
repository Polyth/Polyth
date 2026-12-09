// The phone navigator's "recent" project order: projects with a chat that is
// working come first, then one waiting on the person (an approval, a reply, a
// failure), then one with unread replies, then the rest; within each, the most
// recent chat first, and ties keep the order they came in. Pure, so the open
// Space's list and another Space's group (spaceZones.ts) order the same chats
// the same way.
import type { SessionProjection } from "@polyth/contracts";
import { resolveSessionStatus } from "./sessionStatus.ts";

/** A projection is never changed in place and its rank does not depend on the
 *  time, so each one is ranked once however often the navigator renders. */
const statusPriorityCache = new WeakMap<SessionProjection, number>();

/** 0 working, 1 waiting on the person, 2 unread, 3 quiet. */
export function statusPriority(session: SessionProjection): number {
  let priority = statusPriorityCache.get(session);
  if (priority === undefined) {
    priority = rankSessionStatus(session);
    statusPriorityCache.set(session, priority);
  }
  return priority;
}

function rankSessionStatus(session: SessionProjection): number {
  const status = resolveSessionStatus(session);
  if (status.kind === "working") return 0;
  if (
    status.kind === "needs-approval"
    || status.kind === "needs-reply"
    || status.kind === "failed"
    || status.kind === "epoch-pending"
    || status.kind === "reconciling"
    || status.kind === "unknown"
  ) return 1;
  if ((session.attention?.unread ?? 0) > 0) return 2;
  return 3;
}

/** Scored once per project, not once per comparison: a sort compares each
 *  project several times and a score reads every chat of the project. */
export function orderProjectsByAttention<T extends { id: string }>(
  projects: readonly T[],
  sessionsOf: (projectId: string) => readonly SessionProjection[],
): T[] {
  const scores = new Map(projects.map((project) => {
    const list = sessionsOf(project.id);
    const bestPriority = list.reduce((best, session) => Math.min(best, statusPriority(session)), 4);
    const latest = list.reduce((value, session) => Math.max(value, session.lastTurnAt ?? session.updatedAt ?? session.createdAt), 0);
    return [project.id, { bestPriority, latest }] as const;
  }));
  return [...projects].sort((a, b) => {
    const left = scores.get(a.id)!;
    const right = scores.get(b.id)!;
    return left.bestPriority - right.bestPriority || right.latest - left.latest;
  });
}
