// One task of the agent on a card of its own: its words, when it is done, and
// what else can be done with it. What was changed is saved as the card goes;
// what could not be saved brings it back with the words in it.
import { useEffect, useRef, useState } from "react";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, CheckIcon, DeleteIcon, IconButton, PlayIcon, Tabs } from "../../../apps/web/src/components/ui/index.ts";
import { DUTY_TEXT_LIMIT } from "../src/agentDuties.ts";
import { AgentCards } from "./AgentCards.tsx";
import { addDuty, changeDuty, changeWakeNote, dropWakeNote, runTask, setAsideForNextWake } from "./agentActions.ts";
import { capital } from "./agentDates.ts";
import { nextTimeWords } from "./agentTasks.ts";
import { TaskWords } from "./TaskWords.tsx";

/** How long a task for the next wake may be. */
export const NOTE_LIMIT = 2_000;

/** Longer than this, a task is a text and not a title. */
const TITLE_LIMIT = 160;

/** Done once at the next wake, or looked after at every one. */
export type TaskWhen = "next" | "always";
/** `draft`: what was changed in it and could not be saved, `again` times so far. */
export interface OpenedTask { when: TaskWhen; id: string; draft?: { text: string; when: TaskWhen }; again?: number }

const taskOf = (agent: ScheduleTaskDto, { when, id }: OpenedTask) => (when === "next" ? agent.nextWake : agent.duties)?.find((one) => one.id === id);

export function AgentTaskCard({ agent, opened, onAgain, onClose }: {
  agent: ScheduleTaskDto;
  opened: OpenedTask;
  /** Show it again with what could not be saved. */
  onAgain(opened: OpenedTask): void;
  onClose(): void;
}) {
  const now = taskOf(agent, opened);
  // A run may take a one-time task while it is being read: it is still shown.
  const first = useRef(now);
  const task = first.current;
  const [text, setText] = useState(opened.draft?.text ?? task?.text ?? "");
  const [when, setWhen] = useState<TaskWhen>(opened.draft?.when ?? opened.when);
  // As it was opened: the letters do not change their size under the hand.
  const [long] = useState(text.length > TITLE_LIMIT);
  const given = useRef(false);
  useEffect(() => { if (!task) onClose(); }, [task, onClose]);
  if (!task) return null;
  const words = text.trim();
  const note = opened.when === "next";
  const moved = when !== opened.when;
  const changed = !!now && !!words && (moved || words !== task.text);
  const drop = () => (note ? dropWakeNote(agent, task.id) : changeDuty(agent, task.id, null));
  const save = async (): Promise<boolean> => {
    let kept: boolean;
    if (!moved) kept = await (note ? changeWakeNote(agent, task.id, words) : changeDuty(agent, task.id, words));
    else {
      // The words are somewhere at every moment: they are there before they are gone from here.
      kept = await (when === "always" ? addDuty(agent, words) : setAsideForNextWake(agent, words));
      if (kept) await drop();
    }
    if (!kept) onAgain({ ...opened, draft: { text, when }, again: (opened.again ?? 0) + 1 });
    return kept;
  };
  const doNow = async (): Promise<void> => {
    if (when === "always" && changed && !await save()) return;
    const begun = await runTask(agent, words);
    if (when === "always") return;
    // Done now, a one-time task has nothing left to wait for; one that could not begin waits on, as it was put here.
    if (begun) await drop(); else if (changed) await save();
  };
  return (
    <AgentCards
      label={tr("agents.tasks.task")} at={0} onAt={() => undefined} onClose={onClose}
      onLeave={(how) => { if (how === "aside" && changed && !given.current) void save(); }}
      {...(changed ? { sign: { icon: CheckIcon, label: tr("common.save") } } : {})}
      cards={({ leave }) => {
        /** Something else is done with it than saving its words. */
        const give = (work: () => Promise<unknown>): void => { given.current = true; leave(); void work(); };
        return [{
          key: task.id, title: task.text,
          body: (
            <>
              <div className="agent-card-said" data-long={long || undefined}>
                <p className="agent-card-kicker" data-quiet="">
                  {task.by === "user" ? tr("agents.tasks.byYou") : capital(tr(note ? "agents.plan.byAgent" : "agents.plan.alwaysByAgent"))}
                  <span>{new Date(task.at).toLocaleDateString(getLocale(), { day: "numeric", month: "long" })}</span>
                </p>
                <TaskWords className="agent-card-words" text={text} label={tr("agents.tasks.task")} limit={when === "always" ? DUTY_TEXT_LIMIT : NOTE_LIMIT} onText={setText} onSend={leave} />
              </div>
              <div className="agent-card-answers">
                <Tabs
                  className="agent-card-when" label={tr("agents.tasks.when")} value={when} onChange={(id) => setWhen(id as TaskWhen)}
                  tabs={[{ id: "next", label: nextTimeWords(agent, Date.now()) }, { id: "always", label: tr("agents.tasks.always"), disabled: words.length > DUTY_TEXT_LIMIT }]}
                />
                <div className="agent-card-pair">
                  <Button size="lg" iconStart={PlayIcon} disabled={!words || !now} onClick={() => give(doNow)}>{tr("agents.tasks.doNow")}</Button>
                  <IconButton icon={DeleteIcon} size="lg" label={tr("agents.plan.removeValue", { task: task.text })} disabled={!now} onClick={() => give(drop)} />
                </div>
              </div>
            </>
          ),
        }];
      }}
    />
  );
}
