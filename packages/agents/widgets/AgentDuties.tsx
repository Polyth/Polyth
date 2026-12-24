// What the agent looks after all the time: things with no date and no end, kept
// out of its charter. A press on one opens its words for change; taking it off
// the list is there too, so it never happens by a slip of the thumb.
import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { AgentDutyDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { AddIcon, AlwaysIcon, Button, CheckIcon, DeleteIcon, Icon, IconButton, SendIcon } from "../../../apps/web/src/components/ui/index.ts";
import { DUTY_LIMIT, DUTY_TEXT_LIMIT } from "../src/agentDuties.ts";
import { addDuty, changeDuty } from "./agentActions.ts";
import { agentLive } from "./agentLive.ts";
import { agentState } from "./agentModel.ts";

/** A longer list folds, so the week stays in sight; one over is not worth it. */
const SHOWN = 5;

function Words({ text, label, busy, autoFocus, onText, onSend, onCancel }: {
  text: string; label: string; busy: boolean; autoFocus?: boolean; onText(text: string): void; onSend(): void; onCancel?(): void;
}) {
  const keys = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") { event.preventDefault(); onSend(); }
    if (event.key === "Escape" && onCancel) { event.stopPropagation(); onCancel(); }
  };
  return (
    <textarea
      // The rows are for a browser that cannot size a field by its content.
      rows={Math.min(8, Math.ceil(text.length / 34) || 1)}
      // Empty, it keeps the page's direction: "auto" would read it as left to right.
      dir={text ? "auto" : undefined} enterKeyHint="done" autoComplete="off" maxLength={DUTY_TEXT_LIMIT}
      value={text} placeholder={label} aria-label={label} readOnly={busy} autoFocus={autoFocus} onKeyDown={keys} onChange={(event) => onText(event.target.value)}
    />
  );
}

function Duty({ agent, duty }: { agent: ScheduleTaskDto; duty: AgentDutyDto }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const row = useRef<HTMLLIElement>(null);
  const close = () => {
    setDraft(null);
    requestAnimationFrame(() => row.current?.querySelector("button")?.focus());
  };
  const change = async (text: string | null) => {
    if (busy || text === "") return;
    if (text === duty.text) return close();
    setBusy(true);
    // What could not be saved stays open with its words.
    const kept = await changeDuty(agent, duty.id, text);
    setBusy(false);
    if (kept && text !== null) close();
  };
  return (
    <li ref={row}>
      {draft === null ? (
        <button type="button" className="agent-plan-duty" aria-label={tr("agents.plan.changeAlwaysValue", { task: duty.text })} onClick={() => setDraft(duty.text)}>
          <Icon icon={AlwaysIcon} size="md" />
          <span dir="auto">{duty.text}{duty.by === "agent" && <small>{tr("agents.plan.alwaysByAgent")}</small>}</span>
        </button>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); void change(draft.trim()); }}>
          <IconButton icon={DeleteIcon} size="lg" label={tr("agents.plan.removeValue", { task: duty.text })} disabled={busy} onClick={() => void change(null)} />
          <Words text={draft} label={tr("agents.plan.changeAlwaysValue", { task: duty.text })} busy={busy} autoFocus onText={setDraft} onSend={() => void change(draft.trim())} onCancel={close} />
          <IconButton icon={CheckIcon} type="submit" size="lg" label={tr("common.save")} busy={busy} disabled={busy || !draft.trim()} />
        </form>
      )}
    </li>
  );
}

export default function AgentDuties({ agent }: { agent: ScheduleTaskDto }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const duties = agent.duties ?? [];
  const shown = unfolded || duties.length <= SHOWN + 1 ? duties : duties.slice(0, SHOWN);
  const live = agentLive(agent);
  /** Active, and still nothing will ever wake it: the list alone does not. */
  const asleep = agentState(agent) === "active" && !live.nextWake && !live.running && !agent.eventTriggers?.length;

  const add = async (event?: FormEvent) => {
    event?.preventDefault();
    const words = text.trim();
    if (!words || busy) return;
    setBusy(true);
    const kept = await addDuty(agent, words);
    setBusy(false);
    if (!kept) return;
    setText("");
    setUnfolded(true);
    form.current?.querySelector("textarea")?.focus();
  };

  return (
    <section className="agent-plan-always" aria-label={tr("agents.plan.always")}>
      <h3>{tr("agents.plan.always")}</h3>
      {(!duties.length || asleep) && <p>{tr(duties.length ? "agents.plan.alwaysAsleep" : "agents.plan.alwaysHint")}</p>}
      {duties.length > 0 && <ul>{shown.map((duty) => <Duty key={duty.id} agent={agent} duty={duty} />)}</ul>}
      {shown.length < duties.length && (
        <Button size="sm" variant="ghost" onClick={() => setUnfolded(true)}>{tr("agents.plan.moreValue", { count: duties.length - shown.length })}</Button>
      )}
      {duties.length < DUTY_LIMIT && (
        <form ref={form} onSubmit={(event) => void add(event)}>
          <Icon icon={AddIcon} size="md" />
          <Words text={text} label={tr("agents.plan.addAlways")} busy={busy} onText={setText} onSend={() => void add()} />
          {text.trim() && <IconButton icon={SendIcon} type="submit" size="lg" label={tr("agents.plan.addAlways")} busy={busy} disabled={busy} />}
        </form>
      )}
    </section>
  );
}
