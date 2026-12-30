// The agent's conversations, newest first: what each came to, and forgetting one.
import { useId, useRef, useState } from "react";
import { api, type AgentSegmentDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, Checkbox, ChevronDownIcon, ChevronRightIcon, Dialog, Notice } from "../../../apps/web/src/components/ui/index.ts";
import { MemoryMore, MemoryPending, MemorySection } from "./AgentMemorySection.tsx";
import { day, errorOf, useAlive } from "./agentMemoryData.ts";

const SHOWN = 10;

const dates = (item: AgentSegmentDto): string => {
  const from = day(item.openedAt);
  const to = item.closedAt === undefined ? from : day(item.closedAt);
  return from === to ? from : `${from} – ${to}`;
};
const firstLine = (item: AgentSegmentDto): string =>
  item.threads[0] ?? item.summary?.split("\n").find((line) => line.trim()) ?? tr("agents.mem.noSummary");

function ForgetConversation({ agentId, item, deleted, close, forgotten, failed }: {
  agentId: string; item: AgentSegmentDto; deleted: boolean; close: () => void;
  /** It did not all happen: some of it may have. */
  failed: () => void;
  /** It is forgotten; `note` says what was left undone. */
  forgotten: (note: string) => void;
}) {
  const alive = useAlive();
  const [also, setAlso] = useState(false);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [problem, setProblem] = useState("");
  const forget = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setProblem("");
    try {
      await api.agentMemoryForgetConversation(agentId, item.sessionId, also && !deleted);
      if (alive.current) forgotten("");
    } catch (cause) {
      if (!alive.current) return;
      const { code, status } = errorOf(cause);
      if (code === "conversation-running") forgotten(tr("agents.mem.running"));
      else if (status === 404) forgotten(tr("agents.mem.stale"));
      else {
        setProblem(tr(status === 503 ? "agents.mem.notAll" : "agents.mem.failed"));
        sending.current = false;
        setBusy(false);
        failed();
      }
    }
  };
  return (
    <Dialog
      title={tr("agents.mem.forgetConversationTitle")} size="sm" onClose={() => { if (!sending.current) close(); }}
      footer={<>
        <Button size="sm" disabled={busy} onClick={close}>{tr("common.cancel")}</Button>
        <Button size="sm" variant="danger" busy={busy} disabled={busy} onClick={() => void forget()}>{tr("agents.mem.forget")}</Button>
      </>}
    >
      <div className="agent-mem-forget">
        <p>{tr("agents.mem.forgetConversationBody", { date: dates(item) })}</p>
        <p>{tr("agents.mem.forgetNotebook")}</p>
        {!deleted && <Checkbox checked={also} disabled={busy} onChange={setAlso} label={tr("agents.mem.alsoDelete")} />}
        {problem && <Notice tone="error" role="alert">{problem}</Notice>}
      </div>
    </Dialog>
  );
}

export function AgentMemoryArchive({ agentId, list, openSession, onForgotten }: {
  agentId: string;
  list: { items: AgentSegmentDto[] | null; total: number; failed: boolean; reload: () => unknown; more: () => void };
  openSession?: (sessionId: string) => void;
  onForgotten: () => void;
}) {
  const [shown, setShown] = useState(SHOWN);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [asking, setAsking] = useState<AgentSegmentDto | null>(null);
  const [note, setNote] = useState("");
  const id = useId();
  const toggle = (sessionId: string) => setExpanded((now) => {
    const next = new Set(now);
    if (!next.delete(sessionId)) next.add(sessionId);
    return next;
  });
  return (
    <MemorySection title={tr("agents.mem.conversations")} guide="agent:conversations">
      {note && <Notice tone="warning" role="alert">{note}</Notice>}
      {!list.items ? <MemoryPending failed={list.failed} retry={() => void list.reload()} />
        : list.items.length === 0 ? <p className="agent-memory-hint">{tr("agents.mem.conversationsEmpty")}</p>
          : (
            <ul className="agent-mem-list">
              {list.items.slice(0, shown).map((item) => {
                const open = expanded.has(item.sessionId);
                const panel = `${id}-${item.sessionId}`;
                const when = `${panel}-when`;
                return (
                  <li key={item.sessionId} data-row={item.sessionId} className="agent-mem-row agent-mem-conversation">
                    <div className="agent-mem-main">
                      <p className="agent-mem-meta" id={when}>
                        {item.state === "open" && <span className="agent-mem-flag">{tr("agents.mem.current")}</span>}
                        <span>{dates(item)}</span>
                        {item.sourceDeleted && <span>{tr("agents.mem.textWasDeleted")}</span>}
                      </p>
                      <Button
                        variant="ghost" size="sm" className="agent-mem-expand" aria-expanded={open} {...(open ? { "aria-controls": panel } : {})}
                        iconStart={open ? ChevronDownIcon : ChevronRightIcon} onClick={() => toggle(item.sessionId)}
                      >
                        <span className="agent-mem-clip" dir="auto">{firstLine(item)}</span>
                      </Button>
                      {open && (
                        <div className="agent-mem-summary" id={panel}>
                          <p dir="auto">{item.summary ?? tr("agents.mem.noSummary")}</p>
                          {item.threads.length > 0 && <ul>{item.threads.map((thread) => <li key={thread} dir="auto">{thread}</li>)}</ul>}
                        </div>
                      )}
                    </div>
                    <div className="agent-mem-actions">
                      {openSession && !item.sourceDeleted && (
                        <Button size="sm" variant="ghost" aria-describedby={when} onClick={() => openSession(item.sessionId)}>{tr("agents.mem.openConversation")}</Button>
                      )}
                      <Button size="sm" variant="ghost" aria-describedby={when} onClick={() => { setNote(""); setAsking(item); }}>{tr("agents.mem.forget")}</Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
      {list.items && (
        <MemoryMore
          shown={Math.min(shown, list.items.length)} total={list.total}
          more={() => { setShown(shown + SHOWN); if (shown + SHOWN > list.items!.length) list.more(); }}
        />
      )}
      {asking && (
        <ForgetConversation
          agentId={agentId} item={asking} deleted={asking.sourceDeleted === true} close={() => setAsking(null)} failed={onForgotten}
          forgotten={(said) => { setAsking(null); setNote(said); onForgotten(); }}
        />
      )}
    </MemorySection>
  );
}
