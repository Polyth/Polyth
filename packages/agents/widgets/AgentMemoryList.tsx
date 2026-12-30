// What the agent knows, one fact to a row, and the threads it has left open.
import { useEffect, useId, useState } from "react";
import { api, type AgentMemoryItemDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  Button, confirmAlert, DeleteIcon, EditIcon, IconButton, Notice, PinIcon, Textarea, TextInput,
} from "../../../apps/web/src/components/ui/index.ts";
import { MemoryMore, MemoryPending, MemorySection } from "./AgentMemorySection.tsx";
import { day, FACT_LIMIT, useActions, useAlive, usePaged } from "./agentMemoryData.ts";

/** Where a fact came from, as far as is known. */
export interface MemorySource {
  /** When that conversation began. */
  at?: number;
  deleted: boolean;
}

interface ListProps {
  agentId: string;
  version: number;
  /** The counts above the lists are read again. */
  onChanged: () => Promise<unknown>;
}

const quoted = (text: string): string => text.length > 120 ? `${text.slice(0, 120)}…` : text;

function Source({ item, source, open, describedBy }: { item: AgentMemoryItemDto; source: MemorySource; describedBy: string; open?: (sessionId: string) => void }) {
  const text = source.at === undefined ? tr("agents.mem.sourceUndated") : tr("agents.mem.source", { date: day(source.at) });
  if (source.deleted) return <span>{text} · {tr("agents.mem.textDeleted")}</span>;
  if (!open) return <span>{text}</span>;
  return (
    <Button size="sm" variant="ghost" className="agent-mem-source" aria-describedby={describedBy} onClick={() => open(item.sessionId!)}>{text}</Button>
  );
}

function EditFact({ item, text, setText, stale, busy, save, cancel }: {
  item: AgentMemoryItemDto; text: string; setText: (value: string) => void; stale: boolean; busy: boolean;
  save: () => void; cancel: () => void;
}) {
  return (
    <div className="agent-mem-edit">
      {stale && item.body !== text && <p className="agent-mem-meta" dir="auto">{tr("agents.mem.editCurrent", { text: item.body })}</p>}
      <Textarea
        aria-label={tr("agents.mem.editLabel")} dir="auto" autoFocus autoGrow minRows={2} maxLength={FACT_LIMIT}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); cancel(); } }}
      />
      <div className="agent-mem-edit-foot">
        {text.length > FACT_LIMIT - 50 && <span className="agent-mem-meta" role="status">{`${text.length} / ${FACT_LIMIT}`}</span>}
        <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>{tr("common.cancel")}</Button>
        <Button size="sm" variant="primary" busy={busy} disabled={busy || !text.trim()} onClick={save}>{tr("common.save")}</Button>
      </div>
    </div>
  );
}

export function AgentMemoryFacts({ agentId, version, onChanged, reviewCount, sourceOf, openSession }: ListProps & {
  reviewCount: number;
  sourceOf: (item: AgentMemoryItemDto) => MemorySource | undefined;
  openSession?: (sessionId: string) => void;
}) {
  const [review, setReview] = useState(false);
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQ(typed.trim()), typed ? 250 : 0);
    return () => clearTimeout(timer);
  }, [typed]);
  // Needs review holds every kind of thing waiting, so its count is its list.
  const list = usePaged<AgentMemoryItemDto>(
    (offset, limit) => api.agentMemoryItems(agentId, { ...(review ? { review: true } : { kind: "fact" }), ...(q ? { q } : {}), offset, limit }),
    20, `${review}:${q}:${version}`, `${review}:${q}`,
  );
  const alive = useAlive();
  const { act, working, notice } = useActions(agentId, async () => { await Promise.all([list.reload(), onChanged()]); });
  const [edit, setEdit] = useState<{ id: string; text: string; stale: boolean } | null>(null);
  const textId = useId();

  const forget = async (item: AgentMemoryItemDto, action: "forget" | "reject") => {
    const sure = await confirmAlert(
      tr(action === "forget" ? "agents.mem.forgetMessage" : "agents.mem.rejectMessage", { text: quoted(item.body) }),
      action === "forget"
        ? { title: tr("agents.mem.forgetTitle"), confirmLabel: tr("agents.mem.forget") }
        : { title: tr("agents.mem.rejectTitle"), confirmLabel: tr("agents.mem.reject") },
    );
    if (sure && alive.current) await act(item, action);
  };
  const save = async (item: AgentMemoryItemDto) => {
    if (!edit) return;
    if (await act(item, "edit", edit.text.trim())) setEdit(null);
    else if (alive.current) setEdit((now) => now && { ...now, stale: true });
  };

  return (
    <MemorySection title={tr("agents.mem.facts")} guide="agent:facts">
      <div className="agent-mem-tools">
        <TextInput
          uiSize="sm" type="search" dir="auto" value={typed} maxLength={200}
          aria-label={tr("agents.mem.search")} placeholder={tr("agents.mem.search")}
          onChange={(event) => setTyped(event.target.value)}
        />
        <div className="agent-mem-filter" role="group" aria-label={tr("agents.mem.filter")}>
          {[false, true].map((value) => (
            <Button key={String(value)} size="sm" variant={review === value ? "quiet" : "ghost"} aria-pressed={review === value} onClick={() => setReview(value)}>
              {value ? tr("agents.mem.review", { count: reviewCount }) : tr("agents.mem.all")}
            </Button>
          ))}
        </div>
      </div>
      {notice && <Notice tone="warning" role="alert">{notice}</Notice>}
      {!list.items ? <MemoryPending failed={list.failed} retry={() => void list.reload()} />
        : list.items.length === 0 ? (
          <p className="agent-memory-hint">{tr(list.pending ? "common.loading" : q ? "agents.mem.noMatch" : review ? "agents.mem.reviewEmpty" : "agents.mem.factsEmpty")}</p>
        ) : (
          <ul className="agent-mem-list" {...(list.pending ? { "aria-busy": true } : {})}>
            {list.items.map((item) => {
              const source = item.sessionId ? sourceOf(item) : undefined;
              const id = `${textId}-${item.id}`;
              const busy = working.has(item.id);
              return (
                <li key={item.id} data-row={item.id} className="agent-mem-row">
                  <div className="agent-mem-main">
                    {edit?.id === item.id ? (
                      <EditFact
                        item={item} text={edit.text} stale={edit.stale} busy={busy}
                        setText={(text) => setEdit({ ...edit, text })}
                        save={() => void save(item)} cancel={() => setEdit(null)}
                      />
                    ) : <p className="agent-mem-text" id={id} dir="auto">{item.body}</p>}
                    <p className="agent-mem-meta">
                      {item.pinned && <span className="agent-mem-flag">{tr("agents.mem.pinned")}</span>}
                      <span>{day(item.at)}</span>
                      {source && <Source item={item} source={source} describedBy={id} {...(openSession ? { open: openSession } : {})} />}
                    </p>
                  </div>
                  {item.lifecycle === "candidate" ? (
                    <div className="agent-mem-answer">
                      <Button size="sm" variant="quiet" disabled={busy} aria-describedby={id} onClick={() => void act(item, "accept")}>{tr("agents.mem.accept")}</Button>
                      <Button size="sm" variant="ghost" disabled={busy} aria-describedby={id} onClick={() => void forget(item, "reject")}>{tr("agents.mem.reject")}</Button>
                    </div>
                  ) : edit?.id !== item.id && (
                    <div className="agent-mem-actions">
                      <IconButton
                        size="sm" icon={PinIcon} pressed={item.pinned} disabled={busy} aria-describedby={id}
                        label={tr(item.pinned ? "agents.mem.unpin" : "agents.mem.pin")}
                        onClick={() => void act(item, item.pinned ? "unpin" : "pin")}
                      />
                      <IconButton
                        size="sm" icon={EditIcon} label={tr("agents.mem.edit")} disabled={busy} aria-describedby={id}
                        onClick={() => setEdit({ id: item.id, text: item.body, stale: false })}
                      />
                      <IconButton
                        size="sm" icon={DeleteIcon} label={tr("agents.mem.forget")} disabled={busy} aria-describedby={id}
                        onClick={() => void forget(item, "forget")}
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      {list.pending && !!list.items?.length && <span className="sr-only" role="status">{tr("common.loading")}</span>}
      {list.items && <MemoryMore shown={list.items.length} total={list.total} more={list.more} />}
    </MemorySection>
  );
}

export function AgentMemoryThreads({ agentId, version, onChanged, openCount }: ListProps & { openCount: number }) {
  // The list holds closed threads too: it is read on until the open ones are in.
  const list = usePaged<AgentMemoryItemDto>((offset, limit) => api.agentMemoryItems(agentId, { kind: "thread", offset, limit }), 50, String(version));
  const open = list.items?.filter((item) => item.open !== false) ?? [];
  const alive = useAlive();
  const { act, working, notice } = useActions(agentId, async () => { await Promise.all([list.reload(), onChanged()]); });
  const textId = useId();
  const close = async (item: AgentMemoryItemDto) => {
    const sure = await confirmAlert(tr("agents.mem.closeMessage", { text: quoted(item.body) }), {
      title: tr("agents.mem.closeTitle"), confirmLabel: tr("agents.mem.closeConfirm"), destructive: false,
    });
    if (sure && alive.current) await act(item, "close-thread");
  };
  return (
    <MemorySection title={tr("agents.mem.threads")}>
      {notice && <Notice tone="warning" role="alert">{notice}</Notice>}
      {!list.items ? <MemoryPending failed={list.failed} retry={() => void list.reload()} />
        : open.length === 0 && openCount === 0 ? <p className="agent-memory-hint">{tr("agents.mem.threadsEmpty")}</p>
          : (
            <ul className="agent-mem-list">
              {open.map((item) => (
                <li key={item.id} data-row={item.id} className="agent-mem-row">
                  <div className="agent-mem-main">
                    <p className="agent-mem-text" id={`${textId}-${item.id}`} dir="auto">{item.body}</p>
                    <p className="agent-mem-meta"><span>{tr("agents.mem.since", { date: day(item.at) })}</span></p>
                  </div>
                  <div className="agent-mem-actions">
                    <Button size="sm" variant="ghost" disabled={working.has(item.id)} aria-describedby={`${textId}-${item.id}`} onClick={() => void close(item)}>
                      {tr("agents.mem.close")}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
      {list.items && open.length < openCount && <MemoryMore shown={list.items.length} total={list.total} more={list.more} />}
    </MemorySection>
  );
}
