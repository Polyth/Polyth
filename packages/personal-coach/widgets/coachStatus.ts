// What the coach's matters add to the mark of their project in the navigator.
// Their chats are claimed for the coach's page, so the counts of ordinary
// chats never see them: each is counted here by what its chat does now. The
// host hands out a chat only by its id, so the ids come from the lists that
// were read and from what the chats themselves report.
import type { SessionProjection } from "@polyth/contracts";
import type { ProjectStatusContribution, ProjectStatusSource, WebPackageHost } from "@polyth/web-sdk";
import { COACH_MATTER_PURPOSE } from "../src/template.ts";

const stateOf = (session: SessionProjection): keyof ProjectStatusContribution | null => {
  if (session.status === "archived") return null;
  if (session.attention?.permissions) return "permissions";
  if (session.attention?.questions || session.status === "waiting") return "questions";
  return session.status === "working" ? "working" : session.status === "failed" ? "failed" : null;
};

export function createCoachStatus(sessions: Pick<WebPackageHost["sessions"], "get" | "subscribe" | "subscribeEvents">): {
  source: ProjectStatusSource; learn(ids: Iterable<string>): void; dispose(): void;
} {
  const known = new Set<string>();
  const listeners = new Set<() => void>();
  let shown = "";
  let counts: ReadonlyMap<string, ProjectStatusContribution> = new Map();
  const read = (): void => {
    const next = new Map<string, ProjectStatusContribution>();
    for (const id of known) {
      const session = sessions.get(id);
      const state = session && stateOf(session);
      if (!state) continue;
      const project = next.get(session.projectId) ?? {};
      next.set(session.projectId, { ...project, [state]: (project[state] ?? 0) + 1 });
    }
    // The host's store changes all the time; the mark only with these.
    const now = JSON.stringify([...next]);
    if (now === shown) return;
    shown = now;
    counts = next;
    for (const listener of listeners) listener();
  };
  const learn = (ids: Iterable<string>): void => {
    const before = known.size;
    for (const id of ids) known.add(id);
    if (known.size !== before) read();
  };
  const stops = [
    sessions.subscribe(() => { if (known.size) read(); }),
    sessions.subscribeEvents(({ sessionId }) => {
      if (!known.has(sessionId) && sessions.get(sessionId)?.purpose === COACH_MATTER_PURPOSE) learn([sessionId]);
    }),
  ];
  return {
    source: { read: () => counts, subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; } },
    learn,
    dispose() { for (const stop of stops) stop(); listeners.clear(); },
  };
}
