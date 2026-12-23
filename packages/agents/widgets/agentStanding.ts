// The agent's page as one standing conversation: a stream per agent, kept
// between visits, and the small pieces that turn its runs into words.
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { api, sessionFetch } from "@polyth/session/web-api";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { executionPathParts, executionPresentation } from "../../../apps/web/src/execution.ts";
import { createStandingStream, standingSource, type StandingRequest, type StandingSource, type StandingStream } from "@polyth/standing-chat/widgets";
import { agentLive, newestReportAt } from "./agentLive.ts";
import { statusLine } from "./agentText.ts";
import { failureTitle } from "./agentFailure.ts";
import { formatWake } from "./agentTime.ts";
import { timeOf } from "./agentDates.ts";
import { optimistic } from "./agentsStore.ts";

const PREFIX = "/api/agent-standing";
const streams = new Map<string, { stream: StandingStream; current: ScheduleTaskDto }>();

const request: StandingRequest = (path, init) => sessionFetch(path, init ? {
  method: init.method ?? "GET",
  ...(init.body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) } : {}),
  ...(init.signal ? { signal: init.signal } : {}),
} : undefined);

/** One stream per agent, so the reader's place and kept draft survive leaving the page. */
export function agentStream(agent: ScheduleTaskDto): StandingStream {
  let entry = streams.get(agent.id);
  if (!entry) {
    const slot: { stream?: StandingStream; current: ScheduleTaskDto } = { current: agent };
    const base = standingSource(request, PREFIX, { agent: agent.id }, { matters: true });
    const source: StandingSource = {
      ...base,
      // The schedule's seen mark is the one the rest of the product reads.
      seen: (at) => {
        const current = slot.current;
        const mark = newestReportAt(current) ?? at;
        if ((current.seenAt ?? 0) >= mark) return Promise.resolve();
        return optimistic(current.id, { seenAt: mark }, () => api.scheduleSeen(current.id, mark)).catch(() => undefined);
      },
    };
    entry = { stream: createStandingStream(source, { keep: `agents:${agent.id}` }), current: agent };
    streams.set(agent.id, entry);
    slot.stream = entry.stream;
  } else {
    entry.current = agent;
  }
  return entry.stream;
}

/** For tests only: another mount of the same id begins a new visit. */
export function resetAgentStreams(): void {
  streams.clear();
}

/** What changed in the journal since the stream was last read. */
export function journalSignature(agent: ScheduleTaskDto): string {
  const runs = (agent.history ?? []).map((run) => [
    run.runId, run.status, run.finishedAt ?? 0, run.headline ?? "", run.summary?.length ?? 0,
    run.feedback?.verdict ?? "", run.feedback?.note ?? "", run.feedback?.delivered ? 1 : 0,
    (run.letters ?? []).map((letter) => `${letter.id}:${letter.request}:${letter.state}:${letter.subject}`).join("|"),
    (run.needs ?? []).map((need) => `${need.text}:${need.done?.at ?? 0}:${need.done?.answer ?? ""}`).join("|"),
  ].join("\u001f")).join("\u001e");
  const queued = [
    ...(agent.queued ?? []).map((message) => `${message.id ?? ""}\u001f${message.at}\u001f${message.shown ?? message.text}`),
    agent.queuedHeld ? "held" : "",
  ].join("\u001e");
  const notes = (agent.nextWake ?? []).map((note) => `${note.id}\u001f${note.text}`).join("\u001e");
  return `${runs}\u001d${queued}\u001d${notes}`;
}

/** What a working run is doing, in one line of words. */
export function stepDoing(run: ScheduleRunDto, projectRoot: string | null): string {
  if (run.background) return run.background.tasks.join(" · ") || tr("agents.backgroundWork");
  const activity = run.activity;
  if (!activity) return run.sessionId ? tr("agents.liveStarting") : tr("agents.liveWaitingTurn");
  if (activity.kind === "tool" && activity.tool) {
    const presentation = executionPresentation({ tool: activity.tool, input: activity.input ?? {} });
    const parts = presentation.path ? executionPathParts(presentation.path, projectRoot) : undefined;
    const title = parts?.filename ?? presentation.label;
    const preview = parts ? [presentation.label, parts.directory].filter(Boolean).join(" · ") : presentation.preview;
    return preview ? `${title} · ${preview}` : title;
  }
  // Its own words say what it does; "thinking:" before them would say it twice.
  return activity.text || tr(activity.kind === "thinking" ? "agents.liveThinking" : "agents.liveWriting");
}

type LetterStep = NonNullable<ScheduleRunDto["letters"]>[number]["state"];
/** One of its letters stands so: written anew as it was asked to, or on its way out. */
export const letterIs = (run: ScheduleRunDto | null | undefined, ...steps: readonly LetterStep[]): boolean => !!run?.letters?.some(({ state }) => steps.includes(state));

/** What the status line asks the person for: what a run stands at, or what a report asked while nothing runs. */
export function statusAsks(agent: ScheduleTaskDto, needs: readonly unknown[]): "request" | "need" | null {
  const live = agentLive(agent);
  if (live.phase === "review") return null;
  if (live.waiting.length > 0) return "request";
  return needs.length > 0 && live.phase !== "working" && !letterIs(live.running, "rewriting") ? "need" : null;
}

/** The status line, in the order the page answers first: waiting, working, failed, paused, next wake.
 *  What a report asked is named: it may stand in an earlier day, among the words of that report. */
export function agentStatusLine(agent: ScheduleTaskDto, needs: readonly { text: string }[], now = Date.now()): string {
  const live = agentLive(agent);
  if (live.phase === "review") return tr("agents.reviewNeeded");
  const asks = statusAsks(agent, needs);
  if (asks === "request") return tr("agents.status.waitingAnswer");
  if (asks === "need") {
    const what = needs[0]!.text;
    return needs.length === 1 ? tr("agents.status.waitingForValue", { what }) : tr("agents.status.waitingForManyValue", { count: needs.length, what });
  }
  if (letterIs(live.running, "rewriting")) return tr("agents.status.rewriting");
  if (live.phase === "working") return tr("agents.status.working");
  if (live.phase === "stopped") return statusLine(agent, live, now, true);
  const last = (agent.history ?? []).find((run) => run.status !== "running" && run.status !== "skipped");
  if (last?.status === "failed" && !last.stopped && live.phase !== "draft") {
    if (agent.enabled && !agent.tripped && !agent.manualOnly && typeof agent.nextRunAt === "number") {
      const sameDay = new Date(agent.nextRunAt).toDateString() === new Date(now).toDateString();
      return sameDay
        ? tr("agents.status.retryAtValue", { time: timeOf(agent.nextRunAt) })
        : tr("agents.status.nextCheckValue", { when: formatWake(agent.nextRunAt, now) });
    }
    return failureTitle(last);
  }
  if (live.phase === "draft") return tr("agents.draftHint");
  if (!agent.enabled) {
    const date = new Date(agent.updatedAt).toLocaleDateString(getLocale(), { day: "numeric", month: "long" });
    return tr("agents.status.pausedSinceValue", { date });
  }
  if (!agent.manualOnly && typeof agent.nextRunAt === "number") {
    const sameDay = new Date(agent.nextRunAt).toDateString() === new Date(now).toDateString();
    return sameDay
      ? tr("agents.status.nextCheckAtValue", { time: timeOf(agent.nextRunAt) })
      : tr("agents.status.nextCheckValue", { when: formatWake(agent.nextRunAt, now) });
  }
  return statusLine(agent, live, now);
}

