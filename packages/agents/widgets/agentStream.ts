// The agent's page as one stream: its conversations (sessions) and the spans
// of lone wakes between them, oldest first. What finished folds to one line;
// the newest part stays open. DOM-free so it is tested directly.
import type { AgentRunArtifactDto, ScheduleRunDto } from "@polyth/session/web-api";
import type { ConversationDay, ConversationItem } from "./agentThreads.ts";
import { quietRun } from "./agentThreads.ts";

/** One day of a segment, with its items in order. */
export interface StreamDay { key: string; at: number; items: ConversationItem[] }

/** A part of the stream: one conversation, or a span of lone wakes. */
export interface StreamSegment {
  key: string;
  /** The conversation's session; absent for a span of lone wakes and for a
   *  conversation the person's waiting message is about to start. */
  sessionId?: string;
  /** Lone wakes (each had a session to itself): not a conversation. */
  loose?: true;
  /** The person's message on its way starts this conversation. */
  upcoming?: true;
  from: number;
  to: number;
  days: StreamDay[];
  /** Every run in it, oldest first. */
  runs: ScheduleRunDto[];
  /** What it began with: the person's first words or the first headline. */
  topic?: string;
  /** Its newest news: the latest report's headline. */
  gist?: string;
  artifacts: number;
  live: boolean;
  /** It holds where the unread reports begin, or a message on its way. */
  fresh: boolean;
}

const firstLine = (text: string | undefined): string | undefined =>
  text?.split("\n").map((line) => line.trim()).find(Boolean)?.slice(0, 140) || undefined;

/** The words that name a conversation: the person's first words, else the
 *  first headline. */
const topicOf = (runs: readonly ScheduleRunDto[]): string | undefined => {
  for (const run of runs) {
    const words = firstLine(run.input) ?? firstLine(run.headline);
    if (words) return words;
  }
  return undefined;
};

/** The newest headline that says something. */
const gistOf = (runs: readonly ScheduleRunDto[]): string | undefined => {
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]!;
    if (run.status === "running" || run.closing || quietRun(run)) continue;
    const words = firstLine(run.headline) ?? firstLine(run.summary);
    if (words) return words;
  }
  return undefined;
};

const itemRuns = (item: ConversationItem): ScheduleRunDto[] =>
  item.kind === "report" || item.kind === "live" ? [item.run] : item.kind === "quiet" ? item.runs : [];

/** The stream's segments, oldest first, from the conversation's days. A
 *  conversation that comes back after another one between is a new segment
 *  of the same session: the stream keeps time. */
export function streamSegments(days: readonly ConversationDay[]): StreamSegment[] {
  const segments: StreamSegment[] = [];
  for (const day of days) {
    for (const thread of day.threads) {
      const last = segments.at(-1);
      const upcoming = thread.opening?.kind === "upcoming";
      const same = !!last && !upcoming && !last.upcoming && (thread.loose
        ? !!last.loose
        : !last.loose && !!thread.sessionId && last.sessionId === thread.sessionId);
      let segment = same ? last! : undefined;
      if (!segment) {
        segment = {
          key: thread.loose ? `loose-${thread.key}` : `conv-${thread.key}`,
          ...(thread.sessionId && !thread.loose ? { sessionId: thread.sessionId } : {}),
          ...(thread.loose ? { loose: true as const } : {}),
          ...(upcoming ? { upcoming: true as const } : {}),
          from: Number.POSITIVE_INFINITY,
          to: 0,
          days: [],
          runs: [],
          artifacts: 0,
          live: false,
          fresh: false,
        };
        segments.push(segment);
      }
      let streamDay = segment.days.at(-1);
      if (!streamDay || streamDay.key !== day.key) {
        streamDay = { key: day.key, at: day.at, items: [] };
        segment.days.push(streamDay);
      }
      for (const item of thread.items) {
        streamDay.items.push(item);
        if (item.kind === "new" || (item.kind === "you" && item.pending)) segment.fresh = true;
        if (item.kind === "live") segment.live = true;
        if (item.kind === "you") {
          segment.from = Math.min(segment.from, item.at);
          segment.to = Math.max(segment.to, item.at);
        }
        for (const run of itemRuns(item)) {
          segment.runs.push(run);
          segment.artifacts += runArtifacts(run).length;
          segment.from = Math.min(segment.from, run.startedAt);
          segment.to = Math.max(segment.to, run.finishedAt ?? run.startedAt);
        }
      }
    }
  }
  for (const segment of segments) {
    if (!Number.isFinite(segment.from)) segment.from = segment.to;
    segment.runs.sort((a, b) => a.startedAt - b.startedAt);
    if (!segment.loose) {
      const topic = topicOf(segment.runs);
      if (topic) segment.topic = topic;
    }
    const gist = gistOf(segment.runs);
    if (gist && gist !== segment.topic) segment.gist = gist;
  }
  // A stream of one segment needs no header; an empty one is dropped.
  return segments.filter((segment) => segment.days.some((day) => day.items.length));
}

/** Segments open when the page opens: the newest, and any that holds news. */
export function openByDefault(segments: readonly StreamSegment[]): Set<string> {
  const open = new Set<string>();
  const newest = segments.at(-1);
  if (newest) open.add(newest.key);
  for (const segment of segments) if (segment.live || segment.fresh) open.add(segment.key);
  return open;
}

/** The segment a run is in. */
export const segmentOfRun = (segments: readonly StreamSegment[], runId: string): StreamSegment | undefined =>
  segments.find((segment) => segment.runs.some((run) => run.runId === runId));

/** An artifact with the run that made it. */
export interface StreamArtifact {
  key: string;
  artifact: AgentRunArtifactDto;
  run: ScheduleRunDto;
  at: number;
}

/** What a run made that the page lists: the files it wrote and what the
 *  agent itself listed. A link Polyth once lifted from the run's words is a
 *  source it cited, not something it made; records from before that rule
 *  still carry such links, so they are left out here. */
export function runArtifacts(run: ScheduleRunDto): AgentRunArtifactDto[] {
  return (run.artifacts ?? []).filter((artifact) => artifact.kind !== "link" || artifact.source === "agent");
}

/** Which artifacts the panel lists: everything, those the agent listed, or
 *  those Polyth found. */
export type ArtifactFilter = "all" | "agent" | "auto";

/** Every artifact of the journal, newest first; one per ref (the newest run
 *  that produced it wins). */
export function streamArtifacts(runs: readonly ScheduleRunDto[], filter: ArtifactFilter = "all"): StreamArtifact[] {
  const seen = new Set<string>();
  const out: StreamArtifact[] = [];
  const sorted = [...runs].sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
  for (const run of sorted) {
    for (const artifact of runArtifacts(run)) {
      if (filter !== "all" && artifact.source !== filter) continue;
      const id = `${artifact.kind}:${artifact.ref}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ key: `${run.runId}:${id}`, artifact, run, at: artifact.at ?? run.finishedAt ?? run.startedAt });
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Whether the journal holds artifacts of both sources (only then is a
 *  filter worth showing). */
export function artifactSources(runs: readonly ScheduleRunDto[]): { agent: number; auto: number } {
  const keys = { agent: new Set<string>(), auto: new Set<string>() };
  for (const run of runs) for (const artifact of runArtifacts(run)) keys[artifact.source].add(`${artifact.kind}:${artifact.ref}`);
  return { agent: keys.agent.size, auto: keys.auto.size };
}

/** The name an artifact shows: its title, else the file's name or the link's
 *  host and path. */
export function artifactName(artifact: AgentRunArtifactDto): string {
  if (artifact.title?.trim()) return artifact.title.trim();
  if (artifact.kind === "file") return artifact.ref.split("/").filter(Boolean).at(-1) ?? artifact.ref;
  try {
    const url = new URL(artifact.ref);
    const path = url.pathname.replace(/\/$/, "");
    return `${url.host}${path}`.slice(0, 80);
  } catch {
    return artifact.ref.slice(0, 80);
  }
}

/** Local midnight of a moment. */
export const midnightOf = (at: number): number => new Date(at).setHours(0, 0, 0, 0);

/** What happened on each day, for the calendar: the runs of that day (the
 *  person's words or the agent's reports; quiet checks count but do not
 *  mark), keyed by local midnight. */
export interface CalendarDay { at: number; runs: ScheduleRunDto[]; alert: boolean; quietOnly: boolean }

export function calendarDays(runs: readonly ScheduleRunDto[]): Map<number, CalendarDay> {
  const days = new Map<number, CalendarDay>();
  for (const run of [...runs].sort((a, b) => a.startedAt - b.startedAt)) {
    const at = midnightOf(run.startedAt);
    let day = days.get(at);
    if (!day) {
      day = { at, runs: [], alert: false, quietOnly: true };
      days.set(at, day);
    }
    day.runs.push(run);
    if (run.signal === "alert" || run.status === "failed") day.alert = true;
    if (!quietRun(run)) day.quietOnly = false;
  }
  return days;
}
