import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AttachmentRef } from "@polyth/contracts";
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { api } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import { dayOf } from "@polyth/standing-chat";
import {
  Standing, StandingReplies, StandingSaid, useStanding, type StandingField, type StandingKinds, type StandingProps,
  type StandingReturn, type StandingTarget,
} from "@polyth/standing-chat/widgets";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { useElementWidth } from "../../../apps/web/src/useElementWidth.ts";
import {
  ClockIcon, CloseIcon, CopyIcon, DeleteIcon, DownloadIcon, FileIcon, IconButton, NewChatIcon, Notice, PauseIcon, PlayIcon,
  ReplyIcon, SuccessIcon, promptAlert, type LucideIcon, type MenuEntry,
} from "../../../apps/web/src/components/ui/index.ts";
import { optimistic, onAgentPageRequest, putAgent, takeAgentPageRequest, type AgentTab } from "./agentsStore.ts";
import {
  agentName, deliverAgentMessage, deleteAgent, duplicateAgent, markAgentRead, openAgent, pauseAgent, runAgent,
  setAsideForNextWake, stopAgent,
} from "./agentActions.ts";
import { agentLive } from "./agentLive.ts";
import { agentAttention } from "./agentFailure.ts";
import { useAgentSignInNotice } from "./agentSignIn.tsx";
import { agentStream, agentStatusLine, journalSignature, stepDoing } from "./agentStanding.ts";
import { settleNeed } from "./agentNeeds.ts";
import { useStore, setUiError } from "../../../apps/web/src/store.ts";
import { AgentStandingMark } from "./AgentGlyph.tsx";
import AgentCards from "./AgentCards.tsx";
import AgentArtifacts from "./AgentArtifacts.tsx";
import AgentNotebook from "./AgentNotebook.tsx";
import AgentContextPanel from "./AgentContextPanel.tsx";
import { NavigatorButton } from "./PageBar.tsx";
import { agentKinds } from "./AgentStandingEntries.tsx";
import { AgentPageProvider, useAgentPage, type AgentPageValue, type FeedbackView, type NeedOutcome } from "./agentPage.tsx";
import { artifactSources } from "./agentStream.ts";
import type { OpenNeed } from "../src/agentReport.ts";
import { AGENT_INPUT_LIMIT } from "../src/agentThread.ts";
import { formatWake } from "./agentTime.ts";

const ASIDE_HIDDEN_KEY = "polyth.agents.artifactsHidden";
/** The base shows its own side column from this width (45rem of the app root,
 *  and the agent's own column needs a little more room beside the stream). */
const BESIDE_REM = 60;
const readAsideHidden = (): boolean => {
  try { return globalThis.localStorage?.getItem(ASIDE_HIDDEN_KEY) === "1"; } catch { return false; }
};

/** How the words being written go, when it is not the usual way. */
type Way = { to: "later" } | { to: "fresh" } | { to: "older"; sessionId: string; label: string };

const needKey = (need: Pick<OpenNeed, "runId" | "index">): string => `need-${need.runId}-${need.index}`;

/** The agent's page: one standing conversation, with its memory and settings
 *  as the other views of the same page. */
export default function AgentScreen({
  host,
  agent,
  error,
  onDismissError,
  onReview,
  onExport,
  onConvert,
  settings,
  settingsDirty,
}: {
  host?: WebPackageHost;
  agent: ScheduleTaskDto;
  error: string;
  onDismissError: () => void;
  onReview: (action: "trust-current" | "run-once" | "reject") => void;
  onExport?: () => void;
  onConvert?: () => void;
  settings: ReactNode;
  settingsDirty: boolean;
}) {
  const name = agentName(agent);
  const live = agentLive(agent);
  const repository = agent.source === "loop-file";
  const paused = !agent.enabled;
  const running = live.running;
  const blocked = live.phase === "review";
  const stream = useMemo(() => agentStream(agent), [agent.id]);
  const screenRef = useRef<HTMLDivElement>(null);
  const width = useElementWidth(screenRef);
  const [rem] = useState(() => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
  const beside = width === null || width >= BESIDE_REM * rem;

  const [asked] = useState(() => takeAgentPageRequest(agent.id));
  const [tab, setTab] = useState<AgentTab>(asked?.tab ?? "conversation");
  /** Where a reminder leads: the page of a matter, or their list. */
  const [wanted, setWanted] = useState(asked?.matter);
  const shown = useRef(agent.id);
  useEffect(() => {
    if (shown.current !== agent.id) {
      shown.current = agent.id;
      const request = takeAgentPageRequest(agent.id);
      setTab(request?.tab ?? "conversation");
      setWanted(request?.matter);
      setAsk(null);
      setFeedback({});
      setOutcomes(new Map());
      setTarget(null);
      setMaterialsOpen(false);
      setWay(null);
    }
    const off = onAgentPageRequest(() => {
      const request = takeAgentPageRequest(agent.id);
      if (request?.tab) setTab(request.tab);
      if (request?.matter) { setMaterialsOpen(false); setWanted(request.matter); }
    });
    return () => { off(); };
  }, [agent.id]);

  // A new journal entry in the store (a run ended, a note or feedback was
  // saved, a message was queued) is read again through the stream.
  const signature = useRef<{ id: string; value: string } | null>(null);
  const currentSignature = journalSignature(agent);
  useEffect(() => {
    if (!signature.current || signature.current.id !== agent.id) {
      signature.current = { id: agent.id, value: currentSignature };
      return;
    }
    if (signature.current.value === currentSignature) return;
    signature.current.value = currentSignature;
    void stream.refresh().catch(() => undefined);
  }, [agent.id, currentSignature, stream]);

  // ---- jumps and the artifacts column ---------------------------------------
  const [target, setTarget] = useState<(StandingTarget & { back?: StandingReturn }) | null>(null);
  // Given once, so that the same one can be asked for again.
  useEffect(() => { if (wanted) setWanted(undefined); }, [wanted]);
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const [artifactsHidden, setArtifactsHidden] = useState(readAsideHidden);
  const hideArtifacts = (hidden: boolean) => {
    setArtifactsHidden(hidden);
    try { globalThis.localStorage?.setItem(ASIDE_HIDDEN_KEY, hidden ? "1" : "0"); } catch { /* a preference only */ }
  };
  const sources = artifactSources(agent.history ?? []);
  const artifactCount = sources.agent + sources.auto;
  const sideShown = tab === "conversation" && beside && artifactCount > 0 && !artifactsHidden;
  const jumpTo = useCallback((runId: string) => {
    const run = (agent.history ?? []).find((candidate) => candidate.runId === runId);
    const at = run ? (run.finishedAt ?? run.startedAt) : Date.now();
    const zone = stream.getState().timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    setMaterialsOpen(false);
    setTab("conversation");
    setTarget({ day: dayOf(at, zone), id: `${runId}:report`, back: { label: tr("standing.goBack"), go: () => undefined } });
  }, [agent.history, stream]);
  const openMaterials = () => {
    setTab("conversation");
    if (artifactCount === 0) return;
    if (artifactsHidden && beside) { hideArtifacts(false); return; }
    setMaterialsOpen(true);
  };

  // ---- page state -----------------------------------------------------------
  const [busy, setBusy] = useState(false);
  const [, touch] = useState(0);
  const [feedback, setFeedback] = useState<Record<string, FeedbackView>>({});
  const [ask, setAsk] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, NeedOutcome>>(() => new Map());
  const [way, setWay] = useState<Way | null>(null);
  const askRef = useRef<string | null>(null);
  askRef.current = ask;
  const liveRef = useRef(live);
  liveRef.current = live;
  const agentRef = useRef(agent);
  agentRef.current = agent;

  const guard = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try { await work(); } finally { setBusy(false); }
  };
  const runWithNote = async () => {
    const note = await promptAlert(tr("agents.runWithNoteMessage"), {
      title: tr("agents.runWithNote"),
      confirmLabel: tr("scheduleview.runNow"),
      placeholder: tr("agents.runWithNotePlaceholder"),
    });
    if (note !== null) await guard(() => runAgent(agent, note.trim() || undefined));
  };

  const menu: MenuEntry[] = [
    ...(artifactCount > 0 && !sideShown ? [{
      id: "artifacts", label: tr("agents.artifacts"), icon: FileIcon, onSelect: openMaterials,
    } satisfies MenuEntry] : []),
    ...(live.phase !== "review" && live.phase !== "draft" && !paused && !running ? [{ id: "run", label: tr("scheduleview.runNow"), icon: PlayIcon, onSelect: () => void guard(() => runAgent(agent)) } satisfies MenuEntry] : []),
    ...(live.phase !== "review" && !running ? [{ id: "run-note", label: tr("agents.runWithNote"), icon: PlayIcon, onSelect: () => void runWithNote() } satisfies MenuEntry] : []),
    ...(paused && live.phase !== "review" && !running ? [{ id: "run", label: tr("scheduleview.runNow"), icon: PlayIcon, onSelect: () => void guard(() => runAgent(agent)) } satisfies MenuEntry] : []),
    ...(live.phase !== "review" && live.phase !== "draft" && !paused
      ? [{ id: "pause", label: tr("agents.pauseWakes"), icon: PauseIcon, onSelect: () => void pauseAgent(agent, true) } satisfies MenuEntry]
      : []),
    ...(agent.target?.mode !== "existing-session" && !blocked ? [{
      id: "fresh", label: tr("agents.way.freshAction"), icon: NewChatIcon, onSelect: () => { setTab("conversation"); setWay({ to: "fresh" }); },
    } satisfies MenuEntry] : []),
    ...(live.unread > 0 ? [{ id: "read", label: tr("agents.markRead"), icon: SuccessIcon, onSelect: () => void markAgentRead(agent) } satisfies MenuEntry] : []),
    ...(onExport ? [{ id: "export", label: tr("agents.exportToRepo"), icon: DownloadIcon, onSelect: onExport } satisfies MenuEntry] : []),
    ...(onConvert ? [{ id: "convert", label: tr("agents.convertLoop"), onSelect: onConvert } satisfies MenuEntry] : []),
    ...(!repository ? [
      {
        id: "duplicate",
        label: tr("scheduleview.duplicate"),
        icon: CopyIcon,
        onSelect: () => void duplicateAgent(agent).then((copy) => { if (copy && host) openAgent(host, copy, "settings"); }),
      } satisfies MenuEntry,
      "separator" as const,
      { id: "delete", label: tr("agents.deleteAgent"), icon: DeleteIcon, danger: true, onSelect: () => void deleteAgent(agent) } satisfies MenuEntry,
    ] : []),
  ];

  const signIn = useAgentSignInNotice(host, agent);
  const needs = useMemo(() => {
    const items = agentAttention(agent);
    return items
      .filter((item): item is Extract<typeof item, { kind: "need" }> => item.kind === "need")
      .map((item) => item.need)
      .filter((need) => !outcomes.has(needKey(need)));
  }, [agent, outcomes]);
  // An answer that never reached the agent leaves its request open.
  const openNeedCount = needs.length + [...outcomes.values()].filter((outcome) => outcome.state === "failed").length;

  const feedbackOf = useCallback((run: ScheduleRunDto): FeedbackView | undefined => feedback[run.runId] ?? run.feedback, [feedback]);

  const rate = useCallback(async (runId: string, verdict: "up" | "down" | null, note?: string, at?: number) => {
    const before = feedback[runId];
    const when = Date.now();
    const next: FeedbackView | undefined = verdict === null ? undefined : {
      verdict, ...(note ? { note } : {}), at: when,
    };
    setFeedback((current) => {
      const copy = { ...current };
      if (next) copy[runId] = next; else delete copy[runId];
      return copy;
    });
    const history = (agent.history ?? []).map((run) => run.runId !== runId ? run : verdict === null
      ? { ...run, feedback: undefined }
      : { ...run, feedback: { verdict, ...(note ? { note } : {}), at: when } });
    try {
      await optimistic(agent.id, { history }, () => api.scheduleFeedback(agent.id, runId, verdict, note));
      const zone = stream.getState().timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
      const day = dayOf(at ?? when, zone);
      await stream.refresh(day === stream.getState().today ? undefined : day).catch(() => undefined);
    } catch (cause) {
      setFeedback((current) => {
        const copy = { ...current };
        if (before) copy[runId] = before; else delete copy[runId];
        return copy;
      });
      setUiError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [agent, feedback, stream]);

  const setOutcome = (key: string, outcome: NeedOutcome | null) => {
    setOutcomes((current) => {
      const copy = new Map(current);
      if (outcome) copy.set(key, outcome); else copy.delete(key);
      return copy;
    });
  };

  const answer = useCallback(async (need: OpenNeed, verdict: "yes" | "no" | "done") => {
    const key = needKey(need);
    const run = (agentRef.current.history ?? []).find((candidate) => candidate.runId === need.runId);
    const base: NeedOutcome = {
      key, need, ...(run ? { run } : {}), state: "sending",
      ...(verdict === "done" ? {} : { answer: verdict }),
    };
    setOutcome(key, base);
    const settled = await settleNeed(agentRef.current, need.runId, need.index, true, verdict === "done" ? undefined : verdict);
    if (!settled) { setOutcome(key, null); return; }
    if (verdict === "done") {
      setOutcome(key, { ...base, state: "done", at: Date.now() });
      return;
    }
    const told = await runAgent(agentRef.current, verdict === "yes"
      ? tr("agents.need.approveMessageValue", { need: need.text })
      : tr("agents.need.declineMessageValue", { need: need.text }));
    if (told) {
      setOutcome(key, { ...base, state: verdict === "yes" ? "sent" : "declined", at: Date.now() });
      return;
    }
    // The agent never heard it, so the request stays open wherever it is shown.
    await settleNeed(agentRef.current, need.runId, need.index, false);
    setOutcome(key, { ...base, state: "failed" });
  }, []);

  const retryResponse = useCallback(async (need: OpenNeed) => {
    const key = needKey(need);
    const verdict = outcomes.get(key)?.answer;
    if (verdict) await answer(need, verdict);
  }, [answer, outcomes]);

  const undo = useCallback(async (outcome: NeedOutcome) => {
    const ok = await settleNeed(agentRef.current, outcome.need.runId, outcome.need.index, false);
    if (ok) setOutcome(outcome.key, null);
  }, []);

  const deliver = useCallback(async (id: string, text: string, attachments: readonly AttachmentRef[], by: Way | null) => {
    const asking = askRef.current;
    if (asking) {
      // Own words answer the open "not useful" question: a note, not a message.
      stream.drop(id);
      setAsk(null);
      await rate(asking, "down", text || undefined);
      return { queued: false };
    }
    if (by?.to === "later") {
      if (!(await setAsideForNextWake(agentRef.current, text))) throw new Error("not kept");
      // It stands in today as a note of its own.
      stream.drop(id);
      return { queued: false };
    }
    const atWork = !!liveRef.current.running;
    const result = await deliverAgentMessage(agentRef.current, text || undefined, {
      ...(by ? { continuation: by.to === "fresh" ? "new" as const : "continue" as const } : {}),
      ...(by?.to === "older" ? { sessionId: by.sessionId } : {}),
      ...(attachments.length ? { attachments: [...attachments] } : {}),
      clientId: id,
    });
    return atWork ? { queued: true } : result;
  }, [rate, stream]);

  // ---- today's own entries ---------------------------------------------------
  const arrange = useCallback((entries: readonly import("@polyth/contracts/standing").StandingEntryDto[]) => {
    const out = entries.slice();
    const seenIds = new Set<string>();
    for (const entry of entries) {
      if (entry.kind !== "you") continue;
      if (entry.clientId) seenIds.add(entry.clientId);
      seenIds.add(entry.id);
    }
    for (const queued of agent.queued ?? []) {
      const qid = queued.id;
      const already = entries.some((entry) => entry.kind === "you" && (
        (qid && (entry.clientId === qid || entry.id === qid))
        || (!qid && entry.text === queued.text && Math.abs(entry.at - queued.at) < 60_000)
      ));
      if (already || (qid && seenIds.has(qid))) continue;
      out.push({
        id: `queued:${qid ?? `${queued.at}:${queued.text}`}`,
        kind: "you",
        at: queued.at,
        text: queued.text,
        ...(qid ? { clientId: qid } : {}),
        data: { queued: true, ...(queued.attachments ? { attachmentCount: queued.attachments } : {}) },
      });
    }
    const now = stream.now();
    for (const note of agent.nextWake ?? []) {
      out.push({
        id: `note:${note.id}`,
        kind: "note",
        at: now,
        data: { noteId: note.id, text: note.text, by: note.by },
      });
    }
    const attention = agentAttention(agent);
    if (attention.length > 0 || outcomes.size > 0) {
      out.unshift({ id: "needs", kind: "needs", at: entries[0]?.at ?? now });
    }
    if (!agent.enabled || live.phase === "draft") {
      out.push({ id: "paused", kind: "paused", at: now });
    }
    return out;
  }, [agent, live.phase, outcomes, stream]);

  const views = useMemo(() => ({
    label: tr("agents.tabs"),
    items: [
      { id: "conversation", label: tr("agents.conversation") },
      { id: "memory", label: tr("agents.memory") },
      { id: "settings", label: tr("agents.settings") },
    ],
    current: tab,
    onChange: (id: string) => {
      setTab(id as AgentTab);
      if (id !== "conversation") setMaterialsOpen(false);
    },
    render: (id: string) => {
      if (id === "memory") {
        return (
          <>
            <AgentNotebook task={agent} onSave={async (text) => { putAgent(await api.scheduleUpdate(agent.id, { notebook: text })); }} />
            <section className="agents-section agent-memory-context" aria-labelledby={`context-${agent.id}`}>
              <h2 className="agents-section-title" id={`context-${agent.id}`}>{tr("agents.sectionUsage")}</h2>
              <AgentContextPanel task={agent} {...(host ? { host } : {})} />
            </section>
          </>
        );
      }
      if (id === "settings") {
        return (
          <div className="agent-settings">
            {settingsDirty && <p className="agent-settings-dirty-note" role="status">{tr("agents.unsavedChanges")}</p>}
            {settings}
          </div>
        );
      }
      return null;
    },
  }), [agent, host, settings, settingsDirty, tab]);

  const side = sideShown ? {
    title: tr("agents.artifacts"),
    onClose: () => hideArtifacts(true),
    content: <AgentArtifacts {...(host ? { host } : {})} agent={agent} onJump={jumpTo} embedded />,
  } : null;

  const historyExtra = artifactCount > 0 ? (
    <section className="standing-block">
      <h3 className="standing-cap">{tr("agents.artifacts")}</h3>
      <AgentArtifacts {...(host ? { host } : {})} agent={agent} onJump={jumpTo} embedded />
    </section>
  ) : null;

  const who = useMemo(() => ({
    name,
    you: tr("agents.you"),
    mark: ({ working, small }: { working: boolean; small?: boolean }) => (
      <AgentStandingMark icon={agent.icon} working={working} small={small} />
    ),
  }), [agent.icon, name]);

  const page: AgentPageValue = {
    agent, ...(host ? { host } : {}), live, feedbackOf, ask, setAsk, rate,
    continueIn: (sessionId, label) => {
      setTab("conversation");
      setWay({ to: "older", sessionId, label });
    },
    openSession: (sessionId) => { void host?.conversation.openSession(sessionId); },
    needs, needOutcomes: outcomes,
    answerNeed: (need, verdict) => answer(need, verdict),
    retryNeed: retryResponse,
    undoNeed: undo,
    touch: () => touch((value) => value + 1),
  };

  const statusText = `${agentStatusLine(agent, openNeedCount)}${repository ? ` · ${tr("agents.repository")}` : ""}`;
  const waits = live.waiting.length > 0 || live.phase === "review" || openNeedCount > 0;
  const next = !agent.manualOnly && agent.enabled && typeof agent.nextRunAt === "number" ? agent.nextRunAt : null;
  const ways: Record<Way["to"], { icon: LucideIcon; label: string }> = {
    later: {
      icon: ClockIcon,
      label: next === null ? tr("agents.way.later") : tr("agents.way.laterValue", { when: formatWake(next, Date.now()) }),
    },
    fresh: { icon: NewChatIcon, label: tr("agents.way.fresh") },
    older: { icon: ReplyIcon, label: tr("agents.way.olderValue", { name: way?.to === "older" ? way.label : "" }) },
  };
  const field: StandingField = {
    disabled: blocked,
    menu: { label: tr("agents.way.menu"), entries: [{
      id: "later", icon: ClockIcon, label: tr("agents.way.laterAction"), detail: tr("agents.way.laterDetail"),
      onSelect: () => { setWay({ to: "later" }); },
    }] },
    chip: way && { ...ways[way.to], removeLabel: tr(way.to === "fresh" ? "agents.way.keep" : "agents.way.now"), onRemove: () => setWay(null) },
    lastSent: () => [...(agent.history ?? [])].sort((a, b) => b.startedAt - a.startedAt).find((run) => run.input?.trim())?.input,
    take: (text, attachments) => {
      setWay(null);
      return { deliver: (id) => deliver(id, text.trim(), attachments, way) };
    },
  };

  const projectRoot = useStore((state) => state.projectRegistry.projects.find((project) => project.id === agent.projectId)?.path ?? null);
  const doing = running ? stepDoing(running, projectRoot) : "";
  const openMatter = useCallback((sessionId: string) => { void host?.conversation.openSession(sessionId); }, [host]);
  const talk = useMemo<StandingProps["talk"]>(() => ({
    sessionId: running?.sessionId ?? agent.lastSessionId ?? null,
    live: [],
    working: !!running && live.waiting.length === 0 && !blocked,
    ...(doing ? { doing } : {}),
    writing: null,
    writes: running?.activity?.kind === "text",
    since: running?.startedAt ?? null,
    ended: null,
    permissions: [],
    questions: [],
    warm: () => undefined,
    stop: async () => { await stopAgent(agentRef.current); },
  }), [agent.lastSessionId, blocked, doing, live.waiting.length, running]);

  return (
    <div
      ref={screenRef}
      className="agent-screen"
      data-phase={live.phase}
      data-tab={tab}
      aria-busy={busy || undefined}
    >
      {(error || signIn) && (
        <div className="agent-notices">
          {signIn}
          {error && <Notice tone="error" actions={<IconButton icon={CloseIcon} size="sm" label={tr("common.close")} onClick={onDismissError} />}>
            {error}
          </Notice>}
        </div>
      )}
      <AgentPageProvider value={page}>
        <Standing
          stream={stream}
          kind="agent"
          tint={agent.color && agent.color !== "neutral" ? agent.color : undefined}
          className={settingsDirty ? "agent-settings-dirty" : undefined}
          who={who}
          headStart={<NavigatorButton />}
          kinds={agentKinds as StandingKinds}
          talk={talk}
          thinking={tr("agents.thinking")}
          placeholder={tr("agents.talkShortPlaceholder")}
          send={(text, id, attachments = []) => deliver(id, text, attachments, null)}
          files={{ projectId: agent.projectId, ...(way?.to === "later" ? { off: tr("agents.way.laterNoFiles") } : {}) }}
          maxLength={AGENT_INPUT_LIMIT}
          status={statusText}
          waits={waits}
          views={views}
          menu={menu}
          history={{
            chips: [
              { id: "reports", label: tr("agents.historyReports"), kinds: ["report", "failed"] },
              { id: "checks", label: tr("agents.historyChecks"), kinds: ["quiet"] },
            ],
            worth: ["report"],
            extra: historyExtra,
          }}
          today={arrange}
          awaits={openNeedCount > 0 ? { id: "needs", label: tr("agents.awaitsNeedsValue", { count: openNeedCount }) } : null}
          side={side}
          cards={<AgentCards {...(host ? { host } : {})} agent={agent} live={live} onReview={onReview} onOpenSession={host ? (id) => { void host.conversation.openSession(id); } : undefined} />}
          field={field}
          {...(host ? { matters: { open: openMatter, ...(wanted ? { show: wanted } : {}) } } : {})}
          empty={<AgentEmpty />}
          target={target}
          onOverBack={() => setMaterialsOpen(false)}
          over={materialsOpen ? (
            <div className="agent-materials-over" role="dialog" aria-modal="true" aria-label={tr("agents.artifacts")}>
              <div className="agent-materials-head">
                <h2>{tr("agents.artifacts")}</h2>
                <IconButton icon={CloseIcon} size="lg" label={tr("common.close")} onClick={() => setMaterialsOpen(false)} />
              </div>
              <AgentArtifacts {...(host ? { host } : {})} agent={agent} onJump={jumpTo} embedded />
            </div>
          ) : null}
        />
      </AgentPageProvider>
    </div>
  );
}

// The page's first words: what it will do and two ways to begin.
function AgentEmpty() {
  const { agent } = useAgentPage();
  const { say } = useStanding();
  const sentence = useMemo(() => {
    const text = agent.description?.trim() || agent.prompt.trim();
    const first = text.split(/\n+/).map((line) => line.trim()).find(Boolean) ?? "";
    const stop = first.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? first;
    return stop || tr("agents.emptyDefault");
  }, [agent.description, agent.prompt]);
  return (
    <>
      <StandingSaid entry={{ id: "agent-empty", kind: "them", at: Date.now(), text: sentence }} />
      <StandingReplies
        answers={[
          { id: "now", label: tr("agents.emptyReplyNow") },
          { id: "see", label: tr("agents.emptyReplySee") },
        ]}
        onAnswer={({ label }) => say(label)}
      />
    </>
  );
}
