// The Memory view of an agent's page: the notebook, what the agent knows, what
// it has left open, its conversations and what all of it costs. It is mounted
// per agent, so nothing read for one is ever shown under another.
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type AgentMemoryItemDto, type AgentMemoryOverviewDto, type AgentSegmentDto, type ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import AgentContextPanel from "./AgentContextPanel.tsx";
import AgentNotebook, { AgentFeedback } from "./AgentNotebook.tsx";
import AgentNotebookSort from "./AgentNotebookSort.tsx";
import { AgentMemoryArchive } from "./AgentMemoryArchive.tsx";
import { AgentMemoryCosts } from "./AgentMemoryCosts.tsx";
import { AgentMemoryFacts, AgentMemoryThreads, type MemorySource } from "./AgentMemoryList.tsx";
import { MemoryPending, MemorySection } from "./AgentMemorySection.tsx";
import { PAGE_MAX, usePaged } from "./agentMemoryData.ts";
import { putAgent } from "./agentsStore.ts";

export default function AgentMemoryTab({ agent, host }: { agent: ScheduleTaskDto; host?: WebPackageHost }) {
  const [overview, setOverview] = useState<AgentMemoryOverviewDto | null>(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  const [sorting, setSorting] = useState(false);
  const load = useCallback(async () => {
    try {
      setOverview(await api.agentMemory(agent.id));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [agent.id]);
  useEffect(() => { void load(); }, [load, version]);
  const changed = useCallback(() => setVersion((now) => now + 1), []);
  const context = <AgentContextPanel task={agent} {...(host ? { host } : {})} />;
  const notebook = (
    <AgentNotebook
      task={agent}
      onSave={async (text) => { putAgent(await api.scheduleUpdate(agent.id, { notebook: text })); void load(); }}
      {...(overview?.available ? { onSort: () => setSorting(true) } : {})}
    />
  );
  const usage = (
    <MemorySection title={tr("agents.sectionUsage")} className="agent-memory-context">{context}</MemorySection>
  );
  return (
    <div className="agent-mem">
      <MemorySection title={tr("agents.notebook")}>
        {notebook}
        {overview && !overview.available && (
          <p className="agent-memory-hint">{tr(overview.reason === "no-owner" ? "agents.mem.noOwner" : "agents.mem.off")}</p>
        )}
      </MemorySection>
      {!overview ? <MemoryPending failed={failed} retry={() => void load()} />
        : overview.available
          ? <Known agent={agent} {...(host ? { host } : {})} overview={overview} version={version} reload={load} changed={changed}>{context}</Known>
          : null}
      <AgentFeedback task={agent} />
      {!overview?.available && usage}
      {sorting && <AgentNotebookSort task={agent} close={() => setSorting(false)} moved={changed} />}
    </div>
  );
}

function Known({ agent, host, overview, version, reload, changed, children }: {
  agent: ScheduleTaskDto; host?: WebPackageHost; overview: AgentMemoryOverviewDto;
  version: number; reload: () => Promise<void>; changed: () => void; children: React.ReactNode;
}) {
  const segments = usePaged<AgentSegmentDto>((offset, limit) => api.agentMemorySegments(agent.id, offset, limit), PAGE_MAX, String(version));
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(() => new Set());
  const note = useCallback((items: readonly AgentMemoryItemDto[]) => {
    const gone = items.flatMap((item) => item.sourceDeleted && item.sessionId ? [item.sessionId] : []);
    if (gone.length) setDeleted((now) => gone.every((id) => now.has(id)) ? now : new Set([...now, ...gone]));
  }, []);
  // A conversation's summary record says whether its own text is still there.
  useEffect(() => {
    void api.agentMemoryItems(agent.id, { kind: "summary", limit: PAGE_MAX }).then(({ items }) => note(items), () => undefined);
  }, [agent.id, note, version]);
  const starts = useMemo(() => {
    const found = new Map<string, number>();
    for (const run of agent.history ?? []) {
      if (run.sessionId) found.set(run.sessionId, Math.min(run.startedAt, found.get(run.sessionId) ?? run.startedAt));
    }
    for (const item of segments.items ?? []) found.set(item.sessionId, item.openedAt);
    return found;
  }, [agent.history, segments.items]);
  const sourceOf = useCallback((item: AgentMemoryItemDto): MemorySource => {
    const at = starts.get(item.sessionId!);
    return { ...(at !== undefined ? { at } : {}), deleted: item.sourceDeleted === true || deleted.has(item.sessionId!) };
  }, [deleted, starts]);
  const openSession = useMemo(
    () => host ? (sessionId: string) => { void host.conversation.openSession(sessionId, { back: true }); } : undefined,
    [host],
  );
  const lists = { agentId: agent.id, version, onChanged: reload };
  return (
    <>
      <AgentMemoryFacts
        {...lists} reviewCount={overview.counts.review} sourceOf={sourceOf} onItems={note}
        {...(openSession ? { openSession } : {})}
      />
      <AgentMemoryThreads {...lists} openCount={overview.counts.threads} />
      <AgentMemoryArchive
        agentId={agent.id} list={segments} deleted={deleted} onForgotten={changed}
        {...(openSession ? { openSession } : {})}
      />
      <AgentMemoryCosts costs={overview.costs}>{children}</AgentMemoryCosts>
    </>
  );
}
