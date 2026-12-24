// The `team-task/created` block in a conversation, in the chat's activity-block
// family: no plate, text on the conversation's column, a hairline thread under
// the mark. It folds the task's later updates, so it stays current.
import "./styles.css";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SessionEvent } from "@polyth/contracts";
import type { WebPackageHost } from "@polyth/web-sdk";
import { Button, Icon, Menu } from "../../../apps/web/src/components/ui/index.ts";
import { CheckIcon, TasksIcon } from "../../../apps/web/src/components/ui/icons.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import type { TeamTask, TeamTaskStage } from "../src/model.ts";
import { canReadChat, loadPeople, moveTask, refreshConversationTasks, startTask, useTeamTasks } from "./client.ts";
import { personLabel, stageLabel } from "./labels.ts";
import { foldTask, newerTask, stageLine, startRequest, taskActions, type TaskPersonChoice } from "./logic.ts";

const NO_EVENTS: readonly SessionEvent[] = [];

function usePeople(sessionId: string): TaskPersonChoice[] {
  const [people, setPeople] = useState<TaskPersonChoice[]>([]);
  useEffect(() => {
    let live = true;
    void loadPeople(sessionId).then((items) => { if (live) setPeople(items); }, () => { /* names stay generic */ });
    return () => { live = false; };
  }, [sessionId]);
  return people;
}

/** The builder always can; for anyone else the shell's list or the server says. */
function useCanOpenChat(host: WebPackageHost, task: TeamTask | undefined, me: string | undefined): boolean {
  const sessionId = task?.sessionId;
  const known = Boolean(sessionId && (task?.builder === me || host.sessions.get(sessionId)));
  const [probed, setProbed] = useState<string | null>(null);
  useEffect(() => {
    if (!sessionId || known || !me) return;
    let live = true;
    void canReadChat(sessionId).then((open) => { if (live && open) setProbed(sessionId); });
    return () => { live = false; };
  }, [sessionId, known, me]);
  return known || (sessionId !== undefined && probed === sessionId);
}

function Brief({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || open) return;
    const measure = () => setLong(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, open]);
  return (
    <>
      <p ref={ref} className={`team-task__brief${open ? " is-open" : ""}`} dir="auto">{text}</p>
      {(long || open) && (
        <button type="button" className="team-task__more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? tr("teamtasks.less") : tr("teamtasks.more")}
        </button>
      )}
    </>
  );
}

export default function TaskBlock({ host, event }: { host: WebPackageHost; event: SessionEvent }) {
  const conversationId = event.sessionId;
  const read = () => {
    const events = host.sessions.events(conversationId);
    return events.length ? events : NO_EVENTS;
  };
  const events = useSyncExternalStore(host.sessions.subscribe, read, read);
  const { me, tasks } = useTeamTasks();
  const people = usePeople(conversationId);
  // Learns who the reader is and anything newer than the loaded history.
  useEffect(() => {
    void refreshConversationTasks(conversationId).catch(() => { /* history still renders */ });
  }, [conversationId, event.id]);
  const folded = foldTask(event, events);
  const task = folded ? newerTask(folded, tasks.get(folded.id)) : undefined;
  const canOpenChat = useCanOpenChat(host, task, me);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!task) return null;
  const actions = taskActions(task, me, canOpenChat);
  const name = (userId: string) => personLabel(userId, me, people);

  const start = () => {
    setError(null);
    const opened = host.conversation.openConversationStart?.({
      ...startRequest(task),
      onStarted: (sessionId) => {
        void startTask(task.id, sessionId).catch((cause: unknown) => {
          // The new chat has usually taken this block's place on screen.
          const message = host.errors.friendly(tr("teamtasks.linkFailed"), cause);
          setError(message);
          host.errors.show?.(message);
        });
      },
    });
    if (!opened) setError(tr("teamtasks.startFailed"));
  };

  const move = (stage: TeamTaskStage) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void moveTask(task.id, stage)
      .catch((cause: unknown) => setError(host.errors.friendly(tr("teamtasks.moveFailed"), cause)))
      .finally(() => setBusy(false));
  };

  return (
    <section
      className="team-task"
      data-stage={task.stage}
      // The block stands for the message that announced the task, so a jump to
      // that message (a mention, a search hit) lands here.
      data-message-seq={task.noticeSeq}
      aria-label={`${tr("teamtasks.task")}: ${task.title}`}
    >
      <header className="team-task__head">
        <span className="team-task__mark" aria-hidden="true"><Icon icon={TasksIcon} size="sm" /></span>
        <span className="team-task__kind">{tr("teamtasks.task")}</span>
        <span className="team-task__by ui-ellipsis">{tr("teamtasks.by", { name: name(task.createdBy) })}</span>
      </header>
      <div className="team-task__body">
        <p className="team-task__title" dir="auto">{task.title}</p>
        {task.brief && <Brief text={task.brief} />}
        <p className="team-task__people ui-meta">
          <span>{tr("teamtasks.builds", { name: name(task.builder) })}</span>
          <span>{tr("teamtasks.reviews", { name: task.reviewer ? name(task.reviewer) : tr("teamtasks.nobody") })}</span>
        </p>
        <ol className="team-task__stages" aria-label={tr("teamtasks.stages")}>
          {stageLine(task.stage).map(({ stage, state }) => (
            <li
              key={stage}
              data-state={state}
              aria-current={state === "current" ? "step" : undefined}
              aria-label={state === "done" ? tr("teamtasks.stageDone", { stage: stageLabel(stage) }) : undefined}
            >
              {state === "done" && <Icon icon={CheckIcon} size="sm" />}
              <span>{stageLabel(stage)}</span>
            </li>
          ))}
        </ol>
        {(actions.start || actions.openChat || actions.moves.length > 0) && (
          <div className="team-task__actions">
            {actions.start && (
              <Button size="sm" variant="primary" onClick={start}>{tr("teamtasks.start")}</Button>
            )}
            {actions.openChat && (
              <Button size="sm" variant="quiet" onClick={() => void host.conversation.openSession(task.sessionId!, { back: true })}>
                {tr("teamtasks.openChat")}
              </Button>
            )}
            {actions.moves.length > 0 && (
              <Menu
                label={tr("teamtasks.move")}
                align="start"
                entries={actions.moves.map((stage) => ({ id: stage, label: stageLabel(stage), onSelect: () => move(stage) }))}
              >
                {(trigger) => (
                  <Button {...trigger} size="sm" variant="quiet" disabled={busy}>{tr("teamtasks.move")}</Button>
                )}
              </Menu>
            )}
          </div>
        )}
        {error && <p className="team-task__error" role="alert">{error}</p>}
      </div>
    </section>
  );
}
