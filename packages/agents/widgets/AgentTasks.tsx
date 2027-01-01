// The agent's task page, beside its conversation: what waits for the person as
// one stack, then what the agent does and when, then what it always looks
// after, and one field for all of it. A press opens the thing itself; the
// week, the day and the schedule are a page under the hour.
import { useLayoutEffect, useRef, useState, type FocusEvent, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import type { AgentEventSourceDto, ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { AddIcon, AlwaysIcon, BackIcon, ChatIcon, ChevronDownIcon, ChevronRightIcon, Icon, IconButton, PlayIcon, SendIcon, StopIcon } from "../../../apps/web/src/components/ui/index.ts";
import { motionIsReduced } from "../../../apps/web/src/motionPresence.ts";
import { useStore } from "../../../apps/web/src/store.ts";
import { DUTY_LIMIT, DUTY_TEXT_LIMIT } from "../src/agentDuties.ts";
import { addDuty, pauseAgent, runTask, setAsideForNextWake, stopAgent } from "./agentActions.ts";
import { AskTitle, useAsks } from "./AgentAsks.tsx";
import { agentGlyph } from "./AgentGlyph.tsx";
import { agentState } from "./agentModel.ts";
import { openedRows, useOpenedChats, type OpenedRow } from "./agentOpened.ts";
import { useAgentPage } from "./agentPage.tsx";
import AgentPlan from "./AgentPlan.tsx";
import { planTask } from "./agentPlan.ts";
import { NOTE_LIMIT, type OpenedTask, type TaskWhen } from "./AgentTaskCard.tsx";
import { nextTimeWords, wakeWords } from "./agentTasks.ts";
import { useAgents } from "./agentsStore.ts";
import { TaskWords } from "./TaskWords.tsx";

type AddTo = TaskWhen | "now";

/** What waits for the person: the newest of it in sight, the others under it. */
function Stack({ count, title, onOpen }: { count: number; title: ReactNode; onOpen(): void }) {
  return (
    <button type="button" className="agent-asks" data-under={Math.min(2, count - 1)} onClick={onOpen}>
      <small>{tr("agents.status.waitingAnswer")}{count > 1 && <span>{count}</span>}</small>
      <strong dir="auto">{title}</strong>
    </button>
  );
}

function Task({ sign, text, note, tone, title, onOpen }: {
  sign: ReactNode; text: string; note?: string | false; tone?: OpenedRow["tone"]; title?: string; onOpen(): void;
}) {
  return (
    <li>
      <button type="button" className="agent-task" title={title} onClick={onOpen}>
        {sign}
        <span><strong dir="auto">{text}</strong>{note && <small data-tone={tone}>{note}</small>}</span>
      </button>
    </li>
  );
}
const ONCE = <i className="agent-task-once" aria-hidden="true" />;

/** Of what is over, only the newest stays in sight. */
const RECENT = 3;

/** The chats it handed work to. They are the project's own, so a press leads to the chat itself. */
function Opened({ agent }: { agent: ScheduleTaskDto }) {
  const { openSession } = useAgentPage();
  const chats = useOpenedChats(agent.id);
  const projects = useStore((state) => state.projectRegistry.projects);
  const [earlier, setEarlier] = useState(false);
  const rows = openedRows(chats, (chat) => (chat.projectId === agent.projectId ? "" : projects.find(({ id }) => id === chat.projectId)?.name ?? ""));
  if (!rows.length) return null;
  const open = rows.filter((row) => !row.settled).length;
  const shown = earlier ? rows : rows.slice(0, open + RECENT);
  return (
    <section>
      <h2>{tr("agents.opened.title")}</h2>
      <ul data-tasks="opened">
        {shown.map((row) => (
          <Task key={row.id} sign={<Icon icon={ChatIcon} size="md" />} text={row.title} note={row.note} {...(row.tone ? { tone: row.tone } : {})} onOpen={() => openSession(row.id)} />
        ))}
        {shown.length < rows.length && (
          <Task key="earlier" sign={<Icon icon={ChevronDownIcon} size="md" />} text={tr("agents.opened.earlierValue", { count: rows.length - shown.length })} onOpen={() => setEarlier(true)} />
        )}
      </ul>
    </section>
  );
}

function AddTask({ agent, nextTime, onAdded }: { agent: ScheduleTaskDto; nextTime: string; onAdded(to: AddTo): void }) {
  const [text, setText] = useState("");
  const [to, setTo] = useState<AddTo>("next");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const words = text.trim();
  const ways: Array<{ id: AddTo; label: string; off?: boolean }> = [
    { id: "next", label: nextTime },
    { id: "always", label: tr("agents.tasks.always"), off: (agent.duties?.length ?? 0) >= DUTY_LIMIT || words.length > DUTY_TEXT_LIMIT },
    { id: "now", label: tr("agents.tasks.now") },
  ];
  const add = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!words || busy) return;
    setBusy(true);
    const kept = await (to === "always" ? addDuty : to === "now" ? runTask : setAsideForNextWake)(agent, words);
    setBusy(false);
    // What could not be kept stays in the field.
    if (!kept) return;
    setText("");
    field.current?.focus();
    onAdded(to);
  };
  const choose = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const on = ways.filter(({ off }) => !off);
    const next = on[(on.findIndex(({ id }) => id === to) + step + on.length) % on.length]!;
    setTo(next.id);
    event.currentTarget.querySelector<HTMLElement>(`[data-to="${next.id}"]`)?.focus();
  };
  return (
    <form
      className="agent-tasks-add" data-guide="agent:tasks" data-keep-keyboard="" onSubmit={(event) => void add(event)} onFocus={() => setOpen(true)}
      onBlur={(event: FocusEvent<HTMLFormElement>) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        setOpen(false);
        if (!words) setTo("next");
      }}
    >
      {(open || words) && (
        <div className="agent-tasks-to" role="radiogroup" aria-label={tr("agents.tasks.when")} onKeyDown={choose}>
          {ways.map(({ id, label, off }) => (
            <button key={id} type="button" role="radio" data-to={id} aria-checked={to === id} tabIndex={to === id ? 0 : -1} disabled={off} onClick={() => { setTo(id); field.current?.focus(); }}>{label}</button>
          ))}
        </div>
      )}
      <div className="agent-tasks-field">
        <Icon icon={AddIcon} size="md" />
        <TaskWords fieldRef={field} text={text} label={tr("agents.plan.addTask")} limit={to === "always" ? DUTY_TEXT_LIMIT : NOTE_LIMIT} busy={busy} onText={setText} onSend={() => void add()} />
        {words && <IconButton icon={SendIcon} type="submit" size="md" label={tr("agents.plan.addTask")} busy={busy} disabled={busy} />}
      </div>
    </form>
  );
}

export default function AgentTasks({ agent, host, sources, blocked, settingsDirty, schedule, lent, onSchedule, onSettings, onRun, onTalk, onAsks, onTask }: {
  agent: ScheduleTaskDto;
  host?: WebPackageHost;
  sources: readonly AgentEventSourceDto[];
  /** Nobody has looked at this version of it yet. */
  blocked: boolean;
  settingsDirty: boolean;
  /** The page under the hour is open. */
  schedule: boolean;
  /** The window's own Back leaves it. */
  lent: boolean;
  onSchedule(open: boolean): void;
  onSettings(): void;
  /** Show this run's report in the conversation. */
  onRun(runId: string): void;
  onTalk(): void;
  /** Open what waits for the person. */
  onAsks(): void;
  onTask(opened: OpenedTask): void;
}) {
  const { live } = useAgentPage();
  const asks = useAsks();
  const others = useAgents().agents;
  const page = useRef<HTMLDivElement>(null);
  // The page under the hour begins at its top, and the way back leads to where it was opened.
  const left = useRef<number | null>(null);
  const open = (): void => {
    left.current = page.current?.closest(".standing-scroll")?.scrollTop ?? 0;
    onSchedule(true);
  };
  useLayoutEffect(() => {
    if (left.current === null) return;
    const scroll = page.current?.closest(".standing-scroll");
    if (scroll) scroll.scrollTop = schedule ? 0 : left.current;
    page.current?.querySelector<HTMLElement>(schedule ? ".standing-more-head > :is(button, h2)" : ".agent-tasks-when")?.focus({ preventScroll: true });
    if (!schedule) left.current = null;
  }, [schedule]);
  // A row that goes takes the keyboard's place with it: the heading has it then.
  const held = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (!held.current || held.current.isConnected) return;
    held.current = null;
    if (document.activeElement === document.body) page.current?.querySelector<HTMLElement>(".agent-tasks-when")?.focus({ preventScroll: true });
  });
  // Next time the page begins with the tasks again.
  const latest = useRef(onSchedule);
  latest.current = onSchedule;
  useLayoutEffect(() => () => latest.current(false), []);

  if (schedule) {
    return (
      <div ref={page} className="agent-tasks">
        <div className="standing-more-head">
          {!lent && <IconButton size="lg" className="standing-more-back" icon={BackIcon} label={tr("common.back")} onClick={() => onSchedule(false)} />}
          <h2 tabIndex={-1}>{tr("scheduleview.schedule")}</h2>
        </div>
        <AgentPlan
          agent={agent} {...(host ? { host } : {})} sources={sources} blocked={blocked} settingsDirty={settingsDirty}
          onSettings={onSettings} onRun={onRun} onTasks={() => onSchedule(false)}
        />
      </div>
    );
  }

  const now = Date.now();
  const state = agentState(agent);
  const { running } = live;
  const { title, how, hint } = wakeWords(agent, now, { sources, nameOf: (id) => others?.find((one) => one.id === id)?.title ?? "" });
  const nextTime = nextTimeWords(agent, now);
  const notes = (agent.nextWake ?? []).map((note) => (
    <Task key={note.id} sign={ONCE} text={note.text} note={note.by === "agent" && tr("agents.plan.byAgent")} onOpen={() => onTask({ when: "next", id: note.id })} />
  ));
  /** What a run already has in hand is followed in the conversation. */
  const taken = running && [
    ...(running.carried ?? []).map((note) => <Task key={note.id} sign={ONCE} text={note.text} onOpen={onTalk} />),
    ...(agent.queued ?? []).map((words, index) => <Task key={words.id ?? index} sign={ONCE} text={words.shown ?? words.text} note={tr("agents.queue.after")} onOpen={onTalk} />),
  ];
  const added = (to: AddTo): void => {
    requestAnimationFrame(() => {
      const row = page.current?.querySelector(to === "now" ? ".agent-tasks-head" : `[data-tasks="${to}"] > li:last-child`);
      row?.scrollIntoView({ block: "nearest", behavior: motionIsReduced() ? "auto" : "smooth" });
    });
  };
  return (
    <div ref={page} className="agent-tasks" onFocus={(event) => { held.current = event.target; }}>
      {blocked ? <Stack count={1} title={tr("agents.reviewNote")} onOpen={onTalk} />
        : asks.length > 0 && <Stack count={asks.length} title={<AskTitle key={asks[0]!.key} ask={asks[0]!} />} onOpen={onAsks} />}
      <section>
        <div className="agent-tasks-head">
          <h2><button type="button" className="agent-tasks-when" data-guide="agent:when" title={tr("scheduleview.schedule")} onClick={open}><b>{title}</b>{how && <span>{how}</span>}<Icon icon={ChevronRightIcon} size="sm" /></button></h2>
          {running ? <IconButton icon={StopIcon} size="lg" label={tr("agents.stop")} onClick={() => void stopAgent(agent)} />
            : state === "active" ? <IconButton icon={PlayIcon} size="lg" label={tr("scheduleview.runNow")} onClick={() => void runTask(agent)} />
              : state !== "review" && <IconButton icon={PlayIcon} size="lg" label={tr("agents.resume")} onClick={() => void pauseAgent(agent, false)} />}
        </div>
        {hint && <p>{hint}</p>}
        <ul {...(running ? {} : { "data-tasks": "next" })}>
          {running?.input ? <Task sign={ONCE} text={running.input} onOpen={onTalk} />
            : <Task sign={<Icon icon={agentGlyph(agent.icon)} size="md" />} text={planTask(agent)} title={tr("agents.settings")} onOpen={onSettings} />}
          {taken ?? notes}
        </ul>
      </section>
      {/* What it does now is one thing, what waits for its next wake another. */}
      {running && notes.length > 0 && <section><h2>{nextTime}</h2><ul data-tasks="next">{notes}</ul></section>}
      {!!agent.duties?.length && (
        <section data-guide="agent:always">
          <h2>{tr("agents.tasks.always")}</h2>
          <ul data-tasks="always">
            {agent.duties.map((duty) => <Task key={duty.id} sign={<Icon icon={AlwaysIcon} size="md" />} text={duty.text} onOpen={() => onTask({ when: "always", id: duty.id })} />)}
          </ul>
        </section>
      )}
      <Opened key={agent.id} agent={agent} />
      {!blocked && <AddTask agent={agent} nextTime={nextTime} onAdded={added} />}
    </div>
  );
}
