import { useState } from "react";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import { formatNumber, getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, Icon, Notice, Textarea, ThumbsDownIcon, ThumbsUpIcon } from "../../../apps/web/src/components/ui/index.ts";
import { headlineFrom, NOTEBOOK_LIMIT } from "../src/agentReport.ts";
import { formatWake } from "./agentTime.ts";
import { notebookLines } from "./AgentNotebookSort.tsx";

const SORT_FROM = 10;

/** What the agent remembers between conversations: its own "Remember:" notes
 *  and anything the person writes. Every new session starts with it. */
export default function AgentNotebook({ task, onSave, onSort }: {
  task: ScheduleTaskDto;
  onSave: (text: string) => Promise<void>;
  /** Offered for a long notebook when the agent has a memory to move lines into. */
  onSort?: () => void;
}) {
  const saved = task.notebook ?? "";
  const [text, setText] = useState(saved);
  /** The stored text the editor's text began from. */
  const [base, setBase] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const dirty = text !== saved;
  // An untouched editor follows the stored text; a changed one is never written over.
  if (saved !== base && (text === base || text === saved)) {
    setText(saved);
    setBase(saved);
  }
  const moved = saved !== base && dirty && text !== base;
  const load = () => { setText(saved); setBase(saved); };
  const name = task.title?.trim() || tr("agents.untitled");
  const updated = task.notebookUpdatedAt
    ? task.notebookEditedBy === "user"
      ? tr("agents.notebookEditedByUserValue", { when: formatWake(task.notebookUpdatedAt) })
      : tr("agents.notebookEditedByAgentValue", { when: formatWake(task.notebookUpdatedAt) })
    : "";
  const save = async () => {
    setBusy(true);
    setError("");
    setNote("");
    try {
      await onSave(text);
      // What was sent is stored now, however the server trimmed it.
      setBase(text);
      setNote(tr("agents.notebookSaved"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="agent-memory">
      <p className="agent-memory-hint">
        {tr("agents.notebookHint")}
        {updated && <span className="agent-memory-updated">{updated}</span>}
      </p>
      {error && <Notice tone="error">{error}</Notice>}
      {moved && !busy && (
        <Notice tone="warning" role="alert" actions={<Button size="sm" onClick={load}>{tr("agents.mem.loadCurrent")}</Button>}>
          {tr("agents.mem.notebookMoved")}
        </Notice>
      )}
      <Textarea
        className="agent-memory-text"
        dir="auto"
        aria-label={tr("agents.notebookLabelValue", { name })}
        autoGrow
        minRows={6}
        maxRows={30}
        maxLength={NOTEBOOK_LIMIT}
        value={text}
        placeholder={tr("agents.notebookPlaceholder")}
        onChange={(event) => { setText(event.target.value); setNote(""); }}
      />
      {text.trim() && (
        <p className="agent-memory-hint">{tr("agents.mem.tokens", { count: formatNumber(Math.ceil(text.length / 4)) })}</p>
      )}
      <div className="agent-memory-foot">
        <span className="agent-memory-count" role="status">
          {note || `${text.length.toLocaleString(getLocale())} / ${NOTEBOOK_LIMIT.toLocaleString(getLocale())}`}
        </span>
        {!dirty && onSort && notebookLines(saved).length > SORT_FROM && (
          <Button size="sm" variant="quiet" onClick={onSort}>{tr("agents.mem.sort")}</Button>
        )}
        {dirty && (
          <>
            <Button size="sm" variant="ghost" disabled={busy} onClick={load}>{tr("agents.discardChanges")}</Button>
            <Button size="sm" variant="primary" busy={busy} disabled={busy} onClick={() => void save()}>{tr("common.save")}</Button>
          </>
        )}
      </div>
    </div>
  );
}

/** What the person said of the agent's runs. */
export function AgentFeedback({ task }: { task: ScheduleTaskDto }) {
  const feedback = (task.history ?? []).filter((run) => run.feedback);
  return (
      <section className="agents-section agent-memory-feedback" aria-labelledby={`feedback-${task.id}`}>
        <h2 className="agents-section-title" id={`feedback-${task.id}`}>{tr("agents.feedbackHistory")}</h2>
        {feedback.length === 0 ? (
          <p className="agent-memory-hint">{tr("agents.feedbackHistoryEmpty")}</p>
        ) : (
          <ul className="agent-feedback-list">
            {feedback.map((run) => (
              <li key={run.runId} data-verdict={run.feedback!.verdict}>
                <Icon icon={run.feedback!.verdict === "up" ? ThumbsUpIcon : ThumbsDownIcon} size="sm" />
                <span className="agent-feedback-what">
                  <strong>{run.headline ?? headlineFrom(run.summary ?? "") ?? tr("agents.runOk")}</strong>
                  {run.feedback!.note && <span>“{run.feedback!.note}”</span>}
                </span>
                <span className="agent-feedback-when">
                  {formatWake(run.feedback!.at)} · {run.feedback!.delivered ? tr("agents.feedbackHeard") : tr("agents.feedbackPending")}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
  );
}
