// A task's chat says where the task stands: a quiet line beside the title and
// the stage word on its navigator row. Teammates who can open the chat see it.
import "./styles.css";
import { useSyncExternalStore } from "react";
import type { SessionEvent } from "@polyth/contracts";
import type { WebPackageHost } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { useSessionTask } from "./client.ts";
import { stageLabel } from "./labels.ts";
import { newerTask, sessionTask } from "./logic.ts";

const NO_EVENTS: readonly SessionEvent[] = [];

export function TaskRowStage({ sessionId }: { sessionId: string }) {
  const task = useSessionTask(sessionId);
  if (!task) return null;
  const stage = stageLabel(task.stage);
  return (
    <span className="team-task-row ui-meta" data-mark="word" role="img" aria-label={tr("teamtasks.rowLabel", { stage })}>{stage}</span>
  );
}

/** The open chat's own history also carries its task, so a reader who is not
 *  one of the task's people sees the line without another request. */
export function TaskHeaderLine({ host, sessionId }: { host: WebPackageHost; sessionId: string }) {
  const stored = useSessionTask(sessionId);
  const read = () => {
    const events = host.sessions.events(sessionId);
    return events.length ? events : NO_EVENTS;
  };
  const events = useSyncExternalStore(host.sessions.subscribe, read, read);
  const logged = sessionTask(sessionId, events);
  const task = logged ? newerTask(logged, stored) : stored;
  if (!task) return null;
  return <span className="team-task-line ui-meta">{tr("teamtasks.line", { stage: stageLabel(task.stage) })}</span>;
}
