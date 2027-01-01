// A delegated worker: a chat an agent opened with `agent.spawn`. Its reader is
// another agent, so it starts without the text that only serves a person's
// chat, and on a harness that loads connectors from the person's account
// without those. The server knows a worker by a marker it wrote when the chat was
// created, never by anything the chat says. Other tools are not touched: they
// follow the harness and the Space's profile, as in every chat.
import type { SessionProjection } from "@polyth/contracts";
import { ACCOUNT_CONNECTORS_SOURCE_ID, type ContextSourceRef } from "@polyth/plugins";

/** Read by a worker in place of the sections `workerLeavesOut` drops. */
export const delegatedWorkerSection = `## Delegated work

An agent gave you this task and reads your answer; a person may look in. End with a short report: what is true now, proof (commands, results), what you did not check, files, commit when isolated. Last line: \`Result:\` and one sentence for the person, in the language the packet names. What the packet does not leave to you (scope, shared contracts, money, anything hard to undo) is a question in the report, not a guess. Use your question tool only when blocked on the person. No harness-native subagents; delegate via Polyth only if asked. If a person writes, answer them normally.`;

/** The section a worker reads; `connectors` names what its harness would have
 *  loaded from the person's account and does not here. */
export const delegatedWorkerText = (connectors?: string): string => connectors
  ? `${delegatedWorkerSection} The ${connectors} are not available here: if the task needs one, say so in your answer instead of looking for it.`
  : delegatedWorkerSection;

/** Sections, instructions and connectors a worker starts without: how to draw for
 *  a person, run a delegation, keep memory, publish and watch CI. */
const LEFT_OUT: ReadonlySet<string> = new Set([
  "behavior:chat-blocks",
  "behavior:page-apps",
  "behavior:questions",
  "behavior:chat-links",
  "behavior:global-rules",
  "behavior:delegation-routing",
  "harness-runtime.polyth-delegation-policy",
  "memory.long-term-memory-policy",
  "git.policy.polyth-ci",
  "git.policy.polyth-git-publish",
  ACCOUNT_CONNECTORS_SOURCE_ID,
]);

/** Every built-in package that contributes a skill, and whether a worker sees
 *  it listed. A package not named here is one the person installed: kept. */
export const WORKER_SKILL_OWNERS: Readonly<Record<string, boolean>> = {
  // The person's and the project's own skills.
  commands: true,
  // The credential boundary names this one.
  "secure-safe": true,
  "web-search": true,
  browser: true,
  wait: true,
  agents: false,
  "chat-blocks": false,
  "computer-use": false,
  "creative-studio": false,
  github: false,
  "harness-runtime": false,
  "image-generation": false,
  monitoring: false,
  plans: false,
  plugins: false,
  "session-folders": false,
  "session-markers": false,
  "share-chat": false,
  "task-trackers": false,
  todos: false,
  workflow: false,
};

/** Whether a worker starts without this source when no policy says otherwise. */
export function workerLeavesOut(source: ContextSourceRef): boolean {
  if (source.kind === "skill") return Object.hasOwn(WORKER_SKILL_OWNERS, source.owner) && !WORKER_SKILL_OWNERS[source.owner];
  return LEFT_OUT.has(source.id);
}

// Some creates acquire their runtime before the row exists (an agent without a
// model): the marker is known here until the row carries it.
const creating = new Set<string>();

export async function whileCreatingWorker<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
  creating.add(sessionId);
  try {
    return await work();
  } finally {
    creating.delete(sessionId);
  }
}

/** A fork of a worker is a chat of its own, whatever its row says. */
export function isDelegatedWorker(
  session: Pick<SessionProjection, "delegated" | "parentId" | "forkOf"> | Partial<SessionProjection> | undefined,
  sessionId?: string,
): boolean {
  if (!session) return sessionId !== undefined && creating.has(sessionId);
  return session.delegated === true && Boolean(session.parentId) && !session.forkOf;
}
