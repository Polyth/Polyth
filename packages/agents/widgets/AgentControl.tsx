// What the page behind an agent's three dots has beside its settings: what can
// be done with it now, the other pages of it, how its conversation is shown.
import { useRef, useState, type ReactNode } from "react";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import { useStanding } from "@polyth/standing-chat/widgets";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  Button, CopyIcon, DeleteIcon, EditIcon, FileIcon, Icon, NewChatIcon, NotebookIcon, PauseIcon, PlayIcon, SearchIcon, Select, StopIcon,
  SuccessIcon, Switch, TextInput, UndoIcon, type LucideIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import { markAgentRead, pauseAgent, runAgent, stopAgent } from "./agentActions.ts";
import type { AgentLive } from "./agentLive.ts";
import { AgentLine, AgentRow } from "./AgentFold.tsx";

/** What can be done now. The first is what most people come for; one that
 *  makes no sense now is not there, and none of the others moves for it. */
export function AgentActions({ agent, live, busy, guard, onFresh, onReview }: {
  agent: ScheduleTaskDto;
  live: AgentLive;
  busy: boolean;
  guard(work: () => Promise<unknown>): Promise<void>;
  /** Begin a new conversation; absent where Polyth or the agent's one session decides. */
  onFresh?: () => void;
  onReview(): void;
}) {
  const [note, setNote] = useState<string | null>(null);
  const noteSign = useRef<HTMLButtonElement>(null);
  if (live.phase === "review") {
    return (
      <div className="agent-control-note" role="note">
        <p><strong>{tr("agents.reviewNeeded")}</strong>{tr("agents.reviewNote")}</p>
        <Button size="sm" onClick={onReview}>{tr("agents.reviewOpen")}</Button>
      </div>
    );
  }
  const act = (icon: LucideIcon, label: string, press: () => void, rest: { main?: boolean; ref?: typeof noteSign; open?: boolean } = {}): ReactNode => (
    <button
      key={label} type="button" ref={rest.ref} className="agent-act" data-main={rest.main || undefined} disabled={busy} onClick={press}
      {...(rest.open === undefined ? {} : { "aria-expanded": rest.open })}
    >
      <span className="agent-act-disc"><Icon icon={icon} size="lg" /></span>
      <span className="agent-act-label">{label}</span>
    </button>
  );
  const working = !!live.running;
  const draft = live.phase === "draft";
  const run = () => void guard(() => runAgent(agent));
  const closeNote = () => { setNote(null); noteSign.current?.focus(); };
  const send = () => void guard(async () => { if (await runAgent(agent, note?.trim() || undefined)) setNote(null); });
  return (
    <>
      <div className="agent-acts">
        {working ? act(StopIcon, tr("agents.stop"), () => void guard(() => stopAgent(agent)), { main: true })
          : draft ? act(PlayIcon, tr("agents.act.on"), () => void guard(() => pauseAgent(agent, false)), { main: true })
            : act(PlayIcon, tr("agents.act.run"), run, { main: true })}
        {draft ? !working && act(PlayIcon, tr("agents.act.run"), run)
          : agent.enabled ? act(PauseIcon, tr("agents.act.pause"), () => void guard(() => pauseAgent(agent, true)))
            : act(UndoIcon, tr("agents.resume"), () => void guard(() => pauseAgent(agent, false)))}
        {onFresh && act(NewChatIcon, tr("agents.act.fresh"), onFresh)}
        {!working && act(EditIcon, tr("agents.act.note"), () => setNote(note === null ? "" : null), { ref: noteSign, open: note !== null })}
      </div>
      {note !== null && !working && (
        <form
          className="agent-control-say"
          onSubmit={(event) => { event.preventDefault(); if (!busy) send(); }}
          onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeNote(); } }}
        >
          <label className="agent-field">
            <span className="agent-field-label">{tr("agents.runWithNoteMessage")}</span>
            <TextInput autoFocus value={note} placeholder={tr("agents.runWithNotePlaceholder")} onChange={(event) => setNote(event.target.value)} />
          </label>
          <div className="agent-fold-actions">
            <Button size="sm" type="submit" variant="primary" disabled={busy}>{tr("agents.act.run")}</Button>
            <Button size="sm" variant="ghost" onClick={closeNote}>{tr("common.cancel")}</Button>
          </div>
        </form>
      )}
    </>
  );
}

/** The agent's other pages, and what is new in them. */
export function AgentPlaces({ agent, unread, files, narrow, onMemory, onFiles }: {
  agent: ScheduleTaskDto; unread: number; files: number;
  /** The head has no room for the search's own sign. */
  narrow: boolean;
  onMemory(): void; onFiles(): void;
}) {
  const { openHistory } = useStanding();
  return (
    <>
      {unread > 0 && <AgentRow icon={SuccessIcon} label={tr("agents.markRead")} value={String(unread)} onPress={() => void markAgentRead(agent)} />}
      <AgentRow icon={NotebookIcon} label={tr("agents.memory")} leads="memory" onPress={onMemory} />
      {files > 0 && <AgentRow icon={FileIcon} label={tr("agents.artifacts")} value={String(files)} leads="files" onPress={onFiles} />}
      {narrow && <AgentRow icon={SearchIcon} label={tr("standing.history")} leads="history" onPress={() => openHistory()} />}
    </>
  );
}

export function AgentTalkLook({ checks, onChecks, width }: {
  checks: boolean; onChecks(): void;
  /** Absent where there is no width to spare. */
  width?: { value: string; options: ReadonlyArray<{ value: string; label: string }>; onChange(value: string): void };
}) {
  return (
    <>
      <AgentLine label={tr("agents.menu.checks")}>
        <Switch checked={checks} label={tr("agents.menu.checks")} onChange={onChecks} />
      </AgentLine>
      {width && (
        <AgentLine label={tr("settings.chatPage.width")} hint={tr("agents.widthShared")}>
          <Select label={tr("settings.chatPage.width")} align="end" value={width.value} options={width.options} onChange={width.onChange} />
        </AgentLine>
      )}
    </>
  );
}

export function AgentEnd({ onDuplicate, onDelete }: { onDuplicate(): void; onDelete(): void }) {
  return (
    <>
      <AgentRow icon={CopyIcon} label={tr("scheduleview.duplicate")} onPress={onDuplicate} />
      <AgentRow icon={DeleteIcon} label={tr("agents.deleteAgent")} danger onPress={onDelete} />
    </>
  );
}
