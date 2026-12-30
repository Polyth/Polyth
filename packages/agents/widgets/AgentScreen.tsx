import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { AttachmentRef, JsonObject } from "@polyth/contracts";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { AgentEventSourceDto, ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { api } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import { dayOf } from "@polyth/standing-chat";
import {
  Standing, StandingReplies, StandingSaid, useBackStep, useStanding, type StandingAction, type StandingField, type StandingKinds, type StandingProps,
  type StandingReturn, type StandingTarget,
} from "@polyth/standing-chat/widgets";
import { useShellMode } from "../../../apps/web/src/responsiveShell.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { useElementWidth } from "../../../apps/web/src/useElementWidth.ts";
import { setUiSettings, useUiSettings } from "../../../apps/web/src/uiPrefs.ts";
import {
  Button, CalendarIcon, ChatIcon, ClockIcon, CloseIcon, EditIcon, ExternalLinkIcon, IconButton, MailIcon,
  NewChatIcon, NotebookIcon, Notice, ScheduleIcon, ReplyIcon, SettingsIcon, ThumbsDownIcon, ThumbsUpIcon, type LucideIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import { optimistic, onAgentPageRequest, takeAgentPageRequest, type AgentTab } from "./agentsStore.ts";
import {
  agentName, deliverAgentMessage, deleteAgent, duplicateAgent, openAgent,
  agentRouteSaved, changeQueuedMessage, sendQueuedMessages, setAgentRoute, setAsideForNextWake, stopAgent,
} from "./agentActions.ts";
import { agentLive } from "./agentLive.ts";
import { agentAttention } from "./agentFailure.ts";
import { useAgentSignInNotice } from "./agentSignIn.tsx";
import { agentStream, agentStatusLine, journalSignature, letterIs, statusAsks, stepDoing } from "./agentStanding.ts";
import { settleNeed } from "./agentNeeds.ts";
import { useStore, setUiError } from "../../../apps/web/src/store.ts";
import { refreshBackgroundSession } from "../../../apps/web/src/init.ts";
import { AgentStandingMark } from "./AgentGlyph.tsx";
import AgentArtifacts from "./AgentArtifacts.tsx";
import AgentComposerRoute from "./AgentComposerRoute.tsx";
import { routeOfTask } from "./agentModel.ts";
import { AgentFile, type OpenedFile } from "./AgentFile.tsx";
import AgentMemoryTab from "./AgentMemoryTab.tsx";
import { AgentAsks } from "./AgentAsks.tsx";
import { AgentTaskCard, type OpenedTask } from "./AgentTaskCard.tsx";
import AgentTasks from "./AgentTasks.tsx";
import { NavigatorButton } from "./PageBar.tsx";
import { AgentActions, AgentEnd, AgentPlaces, AgentTalkLook } from "./AgentControl.tsx";
import type { EditorSlots } from "./AgentEditor.tsx";
import { AgentDetails } from "./AgentDetails.tsx";
import { agentKinds, type QueuedData } from "./AgentStandingEntries.tsx";
import { continuesInto, segmentBreaks, type SegmentBreak } from "./agentThreads.ts";
import { letterEntryId, type LetterData } from "./AgentLetter.tsx";
import { AgentPageProvider, needKey, useAgentPage, type AgentPageValue, type FeedbackView, type LetterAim } from "./agentPage.tsx";
import { artifactSources } from "./agentStream.ts";
import type { NeedAnswer, OpenNeed } from "../src/agentReport.ts";
import { AGENT_INPUT_LIMIT } from "../src/agentThread.ts";
import { runKind } from "../src/runEntries.ts";
import { formatWake } from "./agentTime.ts";

const ASIDE_HIDDEN_KEY = "polyth.agents.artifactsHidden";
/** The base shows its own side column from this width (45rem of the app root,
 *  and the agent's own column needs a little more room beside the stream). */
const BESIDE_REM = 60;
const readAsideHidden = (): boolean => {
  try { return globalThis.localStorage?.getItem(ASIDE_HIDDEN_KEY) === "1"; } catch { return false; }
};

/** The person wants to see checks that found nothing, too. */
const CHECKS_KEY = "polyth.agents.checks";
const readChecks = (): boolean => {
  try { return globalThis.localStorage?.getItem(CHECKS_KEY) === "1"; } catch { return false; }
};
/** Longer answers go to the agent as they are, without the question in front. */
const ANSWER_MAX = 200;
/** What the server takes as a wish for another wording. */
const WISH_MAX = 2_000;

/** How the words being written go, when it is not the usual way. */
type Way = { to: "later" } | { to: "fresh" } | { to: "older"; sessionId: string; label: string };

/** The run of the newest report, a failed one as well. */
function lastReport(days: ReadonlyMap<string, readonly StandingEntryDto[]>): string | null {
  for (const day of [...days.keys()].sort().reverse()) {
    const entry = days.get(day)!.findLast(({ kind }) => kind === "report" || kind === "failed");
    if (entry) return (entry.data as { runId?: string } | undefined)?.runId ?? null;
  }
  return null;
}

const NO_SOURCES: readonly AgentEventSourceDto[] = [];

function breakEntries(agent: ScheduleTaskDto, read: ReadonlyMap<string, readonly StandingEntryDto[]>): ReadonlyMap<string, SegmentBreak> {
  const runs = new Map<string, ScheduleRunDto>();
  for (const entries of read.values()) {
    for (const { kind, data } of entries) {
      if (kind === "report" || kind === "failed") runs.set((data as unknown as ScheduleRunDto).runId, data as unknown as ScheduleRunDto);
    }
  }
  for (const run of agent.history ?? []) runs.set(run.runId, run);
  const outcome = new Map<string, string>();
  const spoke = (run: ScheduleRunDto) => Boolean(run.input || run.attachments?.length);
  const breaks = segmentBreaks([...runs.values()], (run) => {
    const kind = runKind(run as Parameters<typeof runKind>[0]);
    if (kind) outcome.set(run.runId, kind);
    return spoke(run) || (!!kind && kind !== "quiet");
  });
  // A new session for every run is how some agents work: only a told reason is news there.
  const perRun = agent.target?.mode === "new-session-per-run";
  // The divider stands before whatever the run shows first, in the order the entries are read.
  const first = new Map<string, StandingEntryDto>();
  for (const entry of [...read.values()].flat().sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))) {
    const runId = entry.id.slice(0, entry.id.indexOf(":"));
    if (!first.has(runId)) first.set(runId, entry);
  }
  return new Map(breaks.filter((item) => !perRun || item.reason).map((item) => {
    const run = runs.get(item.beforeRunId)!;
    // A run not read yet is shown from itself, so its first entry is named here.
    return [first.get(run.runId)?.id ?? `${run.runId}:${spoke(run) ? "you" : outcome.get(run.runId)}`, item] as const;
  }));
}

/** The agent's page: one standing conversation with the planner beside it.
 *  Behind the three dots is one page: what can be done with it, its settings,
 *  and its memory as a page under it. */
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
  eventSources = NO_SOURCES,
}: {
  host?: WebPackageHost;
  agent: ScheduleTaskDto;
  error: string;
  onDismissError: () => void;
  onReview: (action: "trust-current" | "run-once" | "reject") => void;
  onExport?: () => void;
  onConvert?: () => void;
  /** Its settings, with what this page puts among them. */
  settings: (slots: EditorSlots) => ReactNode;
  settingsDirty: boolean;
  /** What integrations can wake it, for their names. */
  eventSources?: readonly AgentEventSourceDto[];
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
  /** A notification leads to the newest; a new object goes there again. */
  const [latest, setLatest] = useState<object | null>(asked?.latest ? {} : null);
  const shown = useRef(agent.id);
  useEffect(() => {
    if (shown.current !== agent.id) {
      shown.current = agent.id;
      const request = takeAgentPageRequest(agent.id);
      setTab(request?.tab ?? "conversation");
      setWanted(request?.matter);
      setLatest(request?.latest ? {} : null);
      setAsk(null);
      setFeedback({});
      setAnswering(new Map());
      setAnswered(new Map());
      setEditing(null);
      setTarget(null);
      setMaterialsOpen(false);
      setCard(null);
      setWay(null);
      setAim(null);
    }
    const off = onAgentPageRequest(() => {
      const request = takeAgentPageRequest(agent.id);
      if (request) setCard(null);
      if (request?.tab) { setTab(request.tab); setSchedule(false); }
      if (request?.matter) { setMaterialsOpen(false); setWanted(request.matter); }
      if (request?.latest) { setMaterialsOpen(false); setLatest({}); }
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
    if (beside) { hideArtifacts(false); return; }
    setMaterialsOpen(true);
  };

  // ---- over and under the tasks ----------------------------------------------
  /** What waits for the person, or one task: cards over the page. */
  const [card, setCard] = useState<"asks" | OpenedTask | null>(null);
  /** The schedule, a page under the tasks: each Back leads to them first. */
  const [schedule, setSchedule] = useState(false);
  const scheduled = schedule && tab === "plan";
  const toTasks = () => setSchedule(false);
  useBackStep(scheduled, toTasks);
  const lent = host?.ui.useWindowBack?.(scheduled ? toTasks : null) ?? false;

  // ---- page state -----------------------------------------------------------
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Record<string, FeedbackView>>({});
  const [ask, setAsk] = useState<string | null>(null);
  /** Requests whose answer is on its way, by the id of the words that carry it. */
  const [answering, setAnswering] = useState<ReadonlyMap<string, string>>(() => new Map());
  /** Live requests answered in this visit: they stay where they were asked while the run works on. */
  const [answered, setAnswered] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [editing, setEditing] = useState<string | null>(null);
  const [checks, setChecks] = useState(readChecks);
  const [way, chooseWay] = useState<Way | null>(null);
  /** The letter the next words are about. Either this or a way: one chip stands above the field. */
  const [aim, chooseAim] = useState<LetterAim | null>(null);
  const setWay = (next: Way | null) => { chooseWay(next); if (next) chooseAim(null); };
  const setAim = useCallback((next: LetterAim | null) => { chooseAim(next); if (next) chooseWay(null); }, []);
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
  const toggleChecks = () => {
    setChecks(!checks);
    try { globalThis.localStorage?.setItem(CHECKS_KEY, checks ? "0" : "1"); } catch { /* a preference only */ }
  };
  // The width every chat has, where there is any to spare.
  const phone = useShellMode() !== "wide";
  const { chatWidth } = useUiSettings();
  const widths = [
    { id: "normal", label: tr("settings.pages.normal") }, { id: "wide", label: tr("settings.pages.wide") }, { id: "ultrawide", label: tr("settings.pages.ultraWide") },
  ] as const;
  const signIn = useAgentSignInNotice(host, agent);
  const attention = useMemo(() => agentAttention(agent), [agent]);
  const needs = useMemo(() => attention.flatMap((item) => (item.kind === "need" ? [item.need] : [])).sort((a, b) => b.since - a.since), [attention]);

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

  const keep = (map: ReadonlyMap<string, string>, key: string, value: string | null): ReadonlyMap<string, string> => {
    const next = new Map(map);
    if (value === null) next.delete(key); else next.set(key, value);
    return next;
  };
  const needsRef = useRef(needs);
  needsRef.current = needs;
  const answeringRef = useRef(answering);
  answeringRef.current = answering;

  /** The person's words to the agent, and whether they wait behind the run at work. */
  const post = useCallback(async (text: string, options: Parameters<typeof deliverAgentMessage>[2]) => {
    const atWork = !!liveRef.current.running;
    // A model chosen a moment ago is what these words are for.
    if (!(await agentRouteSaved(agentRef.current.id))) throw new Error("route not saved");
    const result = await deliverAgentMessage(agentRef.current, text || undefined, options);
    return atWork ? { queued: true } : result;
  }, []);

  const answer = useCallback(async (need: OpenNeed, verdict: NeedAnswer | "said", shown: string, id: string) => {
    const key = needKey(need);
    setAnswering((now) => keep(now, key, id));
    const settled = await settleNeed(agentRef.current, need.runId, need.index, true, verdict === "said" ? undefined : verdict);
    if (!settled) throw new Error("not settled");
    const text = verdict === "said"
      ? tr("agents.need.answerMessageValue", { need: need.text, answer: shown })
      : tr(verdict === "yes" ? "agents.need.approveMessageValue" : "agents.need.declineMessageValue", { need: need.text });
    try {
      return await post(text, { clientId: id, shown });
    } catch (cause) {
      // The agent never heard it, so the request stays open wherever it is shown.
      await settleNeed(agentRef.current, need.runId, need.index, false);
      throw cause;
    }
  }, [post]);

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
    // Own words answer the question asked last, unless they were sent elsewhere.
    const [asked] = needsRef.current;
    if (!by && !attachments.length && asked?.kind === "question" && text.length <= ANSWER_MAX && !liveRef.current.waiting.length) {
      return answer(asked, "said", text, id);
    }
    return post(text, {
      ...(by ? { continuation: by.to === "fresh" ? "new" as const : "continue" as const } : {}),
      ...(by?.to === "older" ? { sessionId: by.sessionId } : {}),
      ...(attachments.length ? { attachments: [...attachments] } : {}),
      clientId: id,
    });
  }, [answer, post, rate, stream]);

  const changeQueued = useCallback(async (id: string, text: string | null) => {
    const outcome = await changeQueuedMessage(agentRef.current, id, text);
    if (text === null && outcome === "done") {
      stream.drop(id);
      // The answer was taken back, so what it answered is open again.
      const key = [...answeringRef.current].find(([, words]) => words === id)?.[0];
      const run = key && (agentRef.current.history ?? []).find(({ runId }) => key.startsWith(`need-${runId}-`));
      if (key && run) await settleNeed(agentRef.current, run.runId, Number(key.slice(key.lastIndexOf("-") + 1)), false);
    }
    return outcome;
  }, [stream]);

  // ---- today's own entries ---------------------------------------------------
  const arrange = useCallback((entries: readonly StandingEntryDto[]) => {
    const out = entries.slice();
    const seen = new Map<string, number>();
    entries.forEach((entry, index) => {
      if (entry.kind !== "you") return;
      if (entry.clientId) seen.set(entry.clientId, index);
      seen.set(entry.id, index);
    });
    const now = stream.now();
    const waiting: StandingEntryDto[] = [];
    const taken = new Set<number>();
    for (const queued of agent.queued ?? []) {
      const at = queued.id !== undefined ? seen.get(queued.id)
        : entries.findIndex((entry) => entry.kind === "you" && entry.text === queued.text && Math.abs(entry.at - queued.at) < 60_000);
      if (at !== undefined && at >= 0) taken.add(at);
      const data: QueuedData = { queued: true, ...(queued.id ? { id: queued.id } : {}), last: false, held: !!agent.queuedHeld, pressed: !!queued.shown };
      waiting.push({
        id: `queued:${queued.id ?? `${queued.at}:${queued.text}`}`, kind: "you", at: queued.at, text: queued.shown ?? queued.text,
        ...(queued.id ? { clientId: queued.id } : {}), data: data as unknown as JsonObject,
      });
    }
    const last = waiting.at(-1);
    if (last) last.data = { ...last.data, last: true };
    const rows = out.filter((_, index) => !taken.has(index));
    // A letter stands in its own place from the first asking to the sending. One of a run that
    // has just ended stays until the stream tells of it.
    const zone = stream.getState().timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const held = new Set<string>();
    for (const run of [...(live.running ? [live.running] : []), ...(agent.history ?? []).filter(({ runId, status }) => status !== "running" && runId !== live.running?.runId).slice(0, 3)]) {
      for (const letter of run.letters ?? []) {
        if (run === live.running) held.add(letter.request);
        const id = letterEntryId(run.runId, letter);
        if (rows.some((entry) => entry.id === id) || (run !== live.running && dayOf(letter.at, zone) !== stream.getState().today)) continue;
        const data: LetterData = { runId: run.runId, letter };
        const row: StandingEntryDto = { id, kind: "letter", at: letter.at, data: data as unknown as JsonObject };
        const after = rows.findIndex((entry) => entry.at > letter.at);
        if (run === live.running || after < 0) rows.push(row); else rows.splice(after, 0, row);
      }
    }
    const asked = new Map(live.waiting.filter(({ request }) => !held.has(request.requestId)).map(({ run, request }) => [request.requestId, { at: request.since, runId: run.runId }]));
    for (const requestId of answered.keys()) if (live.running && !asked.has(requestId)) asked.set(requestId, { at: live.running.startedAt, runId: live.running.runId });
    for (const [requestId, { at }] of asked) rows.push({ id: `request:${requestId}`, kind: "request", at, data: { requestId } });
    for (const item of attention) {
      if (item.kind === "need") continue;
      // What stopped it is said once: the notice stands in the place of the run it speaks of.
      const run = item.kind === "stopped" ? item.last : item.run;
      const at = run && !asked.size ? rows.findLastIndex((entry) => entry.kind !== "quiet") : -1;
      const own = at >= 0 && (rows[at]!.data as { runId?: string } | undefined)?.runId === run?.runId ? rows[at]! : null;
      if (own) rows[at] = { ...own, kind: "notice", data: { ...own.data as object, key: item.key } as JsonObject };
      else rows.push({ id: `notice:${item.key}`, kind: "notice", at: now, data: { key: item.key } });
    }
    for (const note of agent.nextWake ?? []) rows.push({ id: `note:${note.id}`, kind: "note", at: now, data: { noteId: note.id, text: note.text, by: note.by } });
    if (blocked) rows.push({ id: "review", kind: "review", at: now });
    else if (!agent.enabled || live.phase === "draft") rows.push({ id: "paused", kind: "paused", at: now });
    // What waits its turn is always the last thing said.
    return [...rows, ...waiting];
  }, [agent, answered, attention, blocked, live, stream]);

  const views: NonNullable<StandingProps["views"]> = {
    label: tr("agents.tabs"),
    items: [
      { id: "conversation", label: tr("agents.conversation"), icon: ChatIcon },
      { id: "plan", label: tr("agents.plan"), icon: ScheduleIcon },
      { id: "memory", label: tr("agents.memory"), icon: NotebookIcon, tucked: true },
      { id: "settings", label: tr("agents.settings"), icon: SettingsIcon, tucked: true, ...(settingsDirty ? { marked: true } : {}) },
    ],
    current: tab,
    beside: "plan",
    more: "settings",
    onChange: (id: string) => {
      setTab(id as AgentTab);
      if (id !== "conversation") setMaterialsOpen(false);
    },
    render: (id: string, column: boolean) => {
      if (id === "plan") {
        return (
          <AgentTasks
            key={agent.id} agent={agent} {...(host ? { host } : {})} sources={eventSources} blocked={blocked} settingsDirty={settingsDirty}
            schedule={schedule} lent={lent} onSchedule={setSchedule}
            onSettings={() => setTab("settings")} onRun={jumpTo} onTalk={() => setTab("conversation")} onAsks={() => setCard("asks")} onTask={setCard}
          />
        );
      }
      if (id === "memory") {
        return <AgentMemoryTab key={agent.id} agent={agent} {...(host ? { host } : {})} />;
      }
      if (id === "settings") {
        const width = widths.find(({ id: width }) => width === chatWidth);
        return settings({
          ...(column ? {} : { who: { status: agentStatusLine(agent, needs), working: !!running } }),
          actions: (
            <AgentActions
              agent={agent} live={live} busy={busy} guard={guard} onReview={() => setTab("conversation")}
              {...(agent.target?.mode !== "existing-session" && agent.conversations !== "auto"
                ? { onFresh: () => { setTab("conversation"); setWay({ to: "fresh" }); } } : {})}
            />
          ),
          places: (
            <AgentPlaces agent={agent} unread={live.unread} files={artifactCount} narrow={!column} onMemory={() => setTab("memory")} onFiles={openMaterials} />
          ),
          view: {
            value: [checks && tr("agents.menu.checks"), !phone && chatWidth !== "normal" && width?.label].filter(Boolean).join(" · "),
            content: (
              <AgentTalkLook
                checks={checks} onChecks={toggleChecks}
                {...(!phone ? { width: {
                  value: chatWidth, options: widths.map(({ id: value, label }) => ({ value, label })),
                  onChange: (value: string) => setUiSettings({ chatWidth: value as typeof chatWidth }),
                } } : {})}
              />
            ),
          },
          file: (
            <>
              {onExport && <Button size="sm" onClick={onExport}>{tr("agents.exportToRepo")}</Button>}
              {onConvert && <Button size="sm" onClick={onConvert}>{tr("agents.convertLoop")}</Button>}
            </>
          ),
          ...(repository ? {} : { end: (
            <AgentEnd
              onDuplicate={() => void duplicateAgent(agent).then((copy) => { if (copy && host) openAgent(host, copy, "settings"); })}
              onDelete={() => void deleteAgent(agent)}
            />
          ) }),
        });
      }
      return null;
    },
  };

  const side = sideShown ? {
    title: tr("agents.artifacts"),
    onClose: () => hideArtifacts(true),
    content: <AgentArtifacts agent={agent} onJump={jumpTo} />,
  } : null;

  const historyExtra = artifactCount > 0 ? (
    <section className="standing-block">
      <h3 className="standing-cap">{tr("agents.artifacts")}</h3>
      <AgentArtifacts agent={agent} onJump={jumpTo} />
    </section>
  ) : null;

  const shownKinds = useMemo(() => agentKinds(checks), [checks]);
  const who = useMemo(() => ({
    name,
    you: tr("agents.you"),
    mark: ({ working, small }: { working: boolean; small?: boolean }) => (
      <AgentStandingMark icon={agent.icon} working={working} small={small} />
    ),
  }), [agent.icon, name]);

  const [request] = live.waiting;
  const notice = attention.find((item) => item.kind !== "need");
  const [need] = needs;
  // Read from the talk itself: it goes further back than the list of runs.
  const lastRun = useSyncExternalStore(stream.subscribe, () => lastReport(stream.getState().entries));
  const continueIn = (run: ScheduleRunDto) => {
    const label = (run.headline ?? run.input ?? "").split("\n").find((line) => line.trim())?.trim().slice(0, 60) || tr("agents.streamConversation");
    setWay({ to: "older", sessionId: run.sessionId!, label });
  };
  const thumb: AgentPageValue["thumb"] = (run, verdict, at) => {
    const off = feedbackOf(run)?.verdict === verdict;
    setAsk(!off && verdict === "down" ? run.runId : null);
    void rate(run.runId, off ? null : verdict, undefined, at);
  };
  // Whatever chat the page opens leads Back to it.
  const openSession = (sessionId: string) => { void host?.conversation.openSession(sessionId, { back: true }); };
  const [file, setFile] = useState<OpenedFile | null>(null);
  const showFile: AgentPageValue["showFile"] = (artifact, run, from) => setFile({ artifact, run, from });
  const openFile: AgentPageValue["openFile"] = (artifact, run) => {
    host?.navigation.openResource({ scheme: "file", locator: artifact.ref, projectId: agent.projectId, sessionId: run.sessionId ?? null });
  };
  // Where the talk went on in a new session, by the entry the divider stands before.
  // Older days bring their runs with them as they are read.
  const read = useSyncExternalStore(stream.subscribe, () => stream.getState().entries);
  const breaks = useMemo(() => breakEntries(agent, read), [agent, read]);
  const page: AgentPageValue = {
    breakBefore: (entryId) => breaks.get(entryId),
    agent, ...(host ? { host } : {}), live, feedbackOf, ask, setAsk, rate, thumb, openSession, openFile, showFile,
    pressFile: phone ? showFile : openFile, toTalk: () => setMaterialsOpen(false),
    last: lastRun,
    main: request ? request.request.requestId : blocked ? "review" : notice ? notice.key : need ? needKey(need) : paused ? "paused" : null,
    needs, answering, answerNeed: answer,
    finishNeed: async (item) => { await settleNeed(agent, item.runId, item.index, true); },
    reopenNeed: async (item) => {
      setAnswering((now) => keep(now, needKey(item), null));
      await settleNeed(agent, item.runId, item.index, false);
    },
    answered, setAnswered: (requestId, words) => setAnswered((now) => keep(now, requestId, words)),
    editing, setEditing, changeQueued, aim, setAim,
    sendQueued: async () => { await sendQueuedMessages(agent); },
    review: onReview,
  };

  /** The chat a message stands in: its run's own. */
  const chatOf = (entry: StandingEntryDto): string | null => {
    const { runId, sessionId } = (entry.data ?? {}) as { runId?: string; sessionId?: string };
    if (sessionId || !runId) return sessionId ?? null;
    const kept = (agent.history ?? []).find((run) => run.runId === runId)?.sessionId;
    if (kept) return kept;
    // Older than the history the page keeps: the answer beside it carries the whole run.
    for (const entries of stream.getState().entries.values()) {
      for (const { data } of entries) if (data?.runId === runId && typeof data.sessionId === "string") return data.sessionId;
    }
    return null;
  };

  /** What can be done with one message, beside answering and copying it. */
  const actionsOf = (entry: StandingEntryDto): readonly StandingAction[] => {
    const data = entry.data as (Partial<QueuedData> & Partial<ScheduleRunDto>) | undefined;
    if (entry.kind === "you" && data?.queued && data.id) {
      const { id } = data;
      return [
        ...(data.pressed ? [] : [{ id: "edit", label: tr("agents.queue.edit"), icon: EditIcon, run: () => setEditing(id) }]),
        { id: "withdraw", label: tr("common.cancel"), icon: CloseIcon, run: () => void changeQueued(id, null) },
      ];
    }
    if (entry.kind === "letter") {
      const { runId } = entry.data as unknown as LetterData;
      const sessionId = (agent.history ?? []).find((run) => run.runId === runId)?.sessionId;
      return sessionId && host ? [{ id: "open", label: tr("agents.openFullChat"), icon: ExternalLinkIcon, run: () => openSession(sessionId) }] : [];
    }
    if (entry.kind !== "report" && entry.kind !== "failed" && !(entry.kind === "notice" && data?.runId)) return [];
    const run = entry.data as unknown as ScheduleRunDto;
    const verdict = feedbackOf(run)?.verdict;
    // An older conversation is gone on with; the current one goes on by itself.
    const older = !!run.sessionId && !run.light && agent.target?.mode !== "existing-session" && agent.conversations !== "auto" && run.sessionId !== continuesInto(agent.followUp);
    return [
      ...(entry.kind === "report" ? [
        { id: "up", label: tr("agents.useful"), icon: ThumbsUpIcon, pressed: verdict === "up", run: () => thumb(run, "up", entry.at) },
        { id: "down", label: tr("agents.notUseful"), icon: ThumbsDownIcon, pressed: verdict === "down", run: () => thumb(run, "down", entry.at) },
      ] : []),
      ...(older ? [{ id: "reply", label: tr("agents.continueConversation"), icon: ReplyIcon, run: () => continueIn(run) }] : []),
      ...(run.sessionId && host ? [{ id: "open", label: tr("agents.openFullChat"), icon: ExternalLinkIcon, run: () => openSession(run.sessionId!) }] : []),
    ];
  };

  // It has just been asked for other words, and its record does not say so yet.
  const [first, ...others] = live.waiting;
  const asking = !!aim?.asked && first?.request.requestId === aim.asked && !others.length;
  const statusText = asking ? tr("agents.status.rewriting") : agentStatusLine(agent, needs);
  const inStatus = !asking && statusAsks(agent, needs) ? { inStatus: tr("agents.status.waitingAnswer") } : {};
  const waits = (live.waiting.length > 0 && !asking) || blocked || needs.length > 0;
  const zone = stream.getState().timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const awaiting = needs.length + live.waiting.length;
  const needRun = need && (agent.history ?? []).find(({ runId }) => runId === need.runId);
  const asksWith = request && request.run.letters?.find((letter) => letter.request === request.request.requestId);
  const awaits = request ? { id: asksWith ? letterEntryId(request.run.runId, asksWith) : `request:${request.request.requestId}`, label: tr("agents.awaitsNeedsValue", { count: awaiting }), ...inStatus }
    : need && needRun ? { id: needKey(need), day: dayOf(needRun.finishedAt ?? needRun.startedAt, zone), label: tr("agents.awaitsNeedsValue", { count: awaiting }), ...inStatus }
      : null;
  const next = !agent.manualOnly && agent.enabled && typeof agent.nextRunAt === "number" ? agent.nextRunAt : null;
  const ways: Record<Way["to"], { icon: LucideIcon; label: string }> = {
    later: {
      icon: ClockIcon,
      label: next === null ? tr("agents.way.later") : tr("agents.way.laterValue", { when: formatWake(next, Date.now()) }),
    },
    fresh: { icon: NewChatIcon, label: tr("agents.way.fresh") },
    older: { icon: ReplyIcon, label: tr("agents.way.olderValue", { name: way?.to === "older" ? way.label : "" }) },
  };
  const project = useStore((state) => state.projectRegistry.projects.find((item) => item.id === agent.projectId));
  const projectRoot = project?.path ?? null;
  const field: StandingField = {
    disabled: blocked,
    // The composer of every chat, unless the agent's settings ask for a plain field.
    ...(agent.simpleComposer ? {} : { chat: repository ? {} /* its route is written in its file */ : {
      config: (
        <AgentComposerRoute
          key={agent.id}
          projectId={agent.projectId}
          spaceId={project?.spaceId}
          route={routeOfTask(agent)}
          host={host}
          onChange={(route) => void setAgentRoute(agent, route)}
        />
      ),
    } }),
    menu: { label: tr("agents.way.menu"), entries: [{
      id: "later", icon: ClockIcon, label: tr("agents.way.laterAction"), detail: tr("agents.way.laterDetail"),
      onSelect: () => { setWay({ to: "later" }); },
    }] },
    chip: aim && !aim.asked ? {
      icon: aim.invite ? CalendarIcon : MailIcon, label: tr(aim.invite ? "agents.letter.aimInvite" : "agents.letter.aim"),
      removeLabel: tr("agents.letter.aimOff"), onRemove: () => setAim(null),
    } : way && { ...ways[way.to], removeLabel: tr(way.to === "fresh" ? "agents.way.keep" : "agents.way.now"), onRemove: () => setWay(null) },
    lastSent: () => [...(agent.history ?? [])].sort((a, b) => b.startedAt - a.startedAt).find((run) => run.input?.trim())?.input,
    take: (text, attachments) => {
      if (aim && !aim.asked) {
        setAim({ ...aim, asked: aim.requestId });
        // Words for the letter alone: neither they nor another copy of it stand in the conversation.
        return { aside: () => api.replyPermission(aim.sessionId, aim.requestId, "reject", undefined, { revise: text.trim() })
          .then(() => refreshBackgroundSession(aim.sessionId).catch(() => undefined), (reason: unknown) => { setAim(aim); throw reason; }) };
      }
      setWay(null);
      return { deliver: (id) => deliver(id, text.trim(), attachments, way) };
    },
  };

  const doing = running ? stepDoing(running, projectRoot) : "";
  const openMatter = useCallback((sessionId: string) => { void host?.conversation.openSession(sessionId, { back: true }); }, [host]);
  const talk = useMemo<StandingProps["talk"]>(() => ({
    sessionId: running?.sessionId ?? agent.lastSessionId ?? null,
    live: [],
    // A letter being rewritten or leaving says so itself, where it stands.
    working: !!running && live.waiting.length === 0 && !blocked && !letterIs(running, "rewriting", "leaving"),
    ...(doing ? { doing } : {}),
    writing: null,
    writes: running?.activity?.kind === "text",
    since: running?.startedAt ?? null,
    ended: null,
    permissions: [],
    questions: [],
    secrets: [],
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
          who={who}
          headStart={<NavigatorButton />}
          kinds={shownKinds as StandingKinds}
          bubbles
          remember={agent.id}
          entryActions={actionsOf}
          details={(entry) => <AgentDetails entry={entry} />}
          {...(host ? { chats: { of: chatOf, open: openSession } } : {})}
          talk={talk}
          thinking={tr("agents.thinking")}
          placeholder={tr("agents.talkShortPlaceholder")}
          send={(text, id, attachments = []) => deliver(id, text, attachments, null)}
          files={{ projectId: agent.projectId, ...(aim && !aim.asked ? { off: tr("agents.letter.aimNoFiles") } : way?.to === "later" ? { off: tr("agents.way.laterNoFiles") } : {}) }}
          maxLength={aim && !aim.asked ? WISH_MAX : AGENT_INPUT_LIMIT}
          status={statusText}
          waits={waits}
          views={views}
          history={{
            chips: [
              { id: "reports", label: tr("agents.historyReports"), kinds: ["report", "failed"] },
              ...(checks ? [{ id: "checks", label: tr("agents.historyChecks"), kinds: ["quiet"] }] : []),
            ],
            worth: ["report"],
            extra: historyExtra,
          }}
          today={arrange}
          awaits={awaits}
          side={side}
          field={field}
          {...(host ? { matters: { open: openMatter, ...(wanted ? { show: wanted } : {}) } } : {})}
          empty={<AgentEmpty />}
          target={target}
          latest={latest}
          onOverBack={() => setMaterialsOpen(false)}
          over={materialsOpen ? (
            <div className="agent-materials-over" role="dialog" aria-modal="true" aria-label={tr("agents.artifacts")}>
              <div className="agent-materials-head">
                <h2>{tr("agents.artifacts")}</h2>
                <IconButton icon={CloseIcon} size="lg" label={tr("common.close")} onClick={() => setMaterialsOpen(false)} />
              </div>
              <AgentArtifacts agent={agent} onJump={jumpTo} />
            </div>
          ) : null}
          surfaces={(
            <>
              {file && <AgentFile key={`${file.run.runId}:${file.artifact.ref}`} file={file} onClose={() => setFile(null)} />}
              {card === "asks" ? <AgentAsks onRun={jumpTo} onTalk={() => setTab("conversation")} onClose={() => setCard(null)} />
                : card && (
                  <AgentTaskCard
                    key={`${card.id}:${card.again ?? 0}`} agent={agent} opened={card} onClose={() => setCard(null)}
                    // Another card may be open by now: that one is not taken from under the hand.
                    onAgain={(again) => setCard((now) => (now && now !== card ? now : again))}
                  />
                )}
            </>
          )}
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
