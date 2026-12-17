// The agent's page as one stream: its conversations and the spans of lone
// wakes between them, what folds open, the journal of artifacts it produced
// and the days the calendar marks. DOM-free, so the parts are tested directly.
import test from "node:test";
import assert from "node:assert/strict";
import type { AgentRunArtifactDto, ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { conversationDays } from "../widgets/agentThreads.ts";
import {
  artifactName, artifactSources, calendarDays, midnightOf, openByDefault, streamArtifacts, streamSegments,
} from "../widgets/agentStream.ts";

const MIN = 60_000;
const now = Date.now();
const run = (over: Partial<ScheduleRunDto> & { runId: string; ago: number }): ScheduleRunDto => {
  const { ago, ...rest } = over;
  return { startedAt: now - ago, finishedAt: now - ago + 2 * MIN, status: "ok", trigger: "schedule", ...rest };
};
function watcher(over: Partial<ScheduleTaskDto> = {}): ScheduleTaskDto {
  return {
    id: "agent-w", projectId: "pr-home", title: "Watcher", prompt: "Watch the services.", kind: "every", everyMinutes: 60,
    enabled: true, createdAt: 1, updatedAt: 1, nextRunAt: null, runs: 5, target: { mode: "new-session-per-run" },
    seenAt: now, history: [], ...over,
  };
}
const artifact = (over: Partial<AgentRunArtifactDto> & Pick<AgentRunArtifactDto, "kind" | "ref" | "source">): AgentRunArtifactDto => over;

test("a conversation, a span of lone wakes, and the same session coming back are separate segments", () => {
  const task = watcher({
    history: [
      run({ runId: "c", ago: 10 * MIN, input: "Fix the cache", sessionId: "s-a", continued: true, headline: "Cache fixed" }),
      run({ runId: "b", ago: 20 * MIN, input: "Check the disk", sessionId: "s-b", headline: "Disk fine" }),
      run({ runId: "loose2", ago: 30 * MIN, sessionId: "s-l2", signal: "quiet" }),
      run({
        runId: "a", ago: 40 * MIN, input: "Check the disk", sessionId: "s-a", headline: "Disk 91%",
        artifacts: [
          artifact({ kind: "file", ref: "reports/disk.md", source: "agent" }),
          artifact({ kind: "link", ref: "https://example.com/disk", source: "auto" }),
        ],
      }),
      run({ runId: "loose1", ago: 50 * MIN, sessionId: "s-l1", signal: "quiet" }),
    ],
  });
  const segments = streamSegments(conversationDays(task, task.seenAt));
  assert.deepEqual(
    segments.map((segment) => [segment.loose ? "loose" : segment.sessionId, segment.runs.map((item) => item.runId)]),
    [["loose", ["loose1"]], ["s-a", ["a"]], ["loose", ["loose2"]], ["s-b", ["b"]], ["s-a", ["c"]]],
    "the stream keeps time: loose wakes, a conversation, loose wakes again, another conversation, then the first one back",
  );
  const first = segments[1]!;
  assert.equal(first.topic, "Check the disk", "a conversation is named by the person's first words");
  assert.equal(first.gist, "Disk 91%", "and says its newest headline");
  assert.equal(first.artifacts, 1, "it counts the artifacts its runs produced, not a link they only cited");
  assert.equal(first.runs.length, 1);
  assert.equal(segments[4]!.topic, "Fix the cache", "its first words, not its latest");
  assert.equal(segments[4]!.gist, "Cache fixed");
  assert.equal(segments[4]!.artifacts, 0);
  for (const segment of segments) {
    assert.ok(segment.from <= segment.to, "every segment spans its runs");
    assert.ok(segment.days.every((day) => day.items.length > 0 || day.key), "its days carry items");
  }
  assert.notEqual(segments[4], segments[1], "a session that comes back after another conversation is a new segment");
});

test("a topic falls back to the first headline; a quiet newest run is not the gist", () => {
  const task = watcher({
    history: [
      run({ runId: "q", ago: 5 * MIN, sessionId: "s-q", signal: "quiet", headline: "Nothing new" }),
      run({ runId: "r1", ago: 20 * MIN, sessionId: "s-q", headline: "Night report" }),
      run({ runId: "r2", ago: 40 * MIN, sessionId: "s-q", continued: true, headline: "Night report" }),
    ],
  });
  const [segment] = streamSegments(conversationDays(task, task.seenAt));
  assert.ok(segment, "the session is one conversation");
  assert.equal(segment.topic, "Night report", "no one spoke, so the first headline names it");
  assert.equal(segment.gist, undefined, "a quiet newest run says nothing new, and the topic is not said twice");
  assert.equal(segment.runs.length, 3);
});

test("the newest part opens, and so does one with news or a run at work", () => {
  const rolling = watcher({
    target: { mode: "dedicated-session" },
    seenAt: now - 30 * MIN,
    history: [
      run({ runId: "live", ago: 2 * MIN, status: "running", sessionId: "s-3" }),
      run({ runId: "news", ago: 20 * MIN, input: "What broke?", sessionId: "s-2", signal: "update", headline: "CI is red" }),
      run({ runId: "read", ago: 60 * MIN, input: "Anything?", sessionId: "s-1", headline: "All quiet" }),
    ],
  });
  const segments = streamSegments(conversationDays(rolling, rolling.seenAt));
  assert.equal(segments.length, 3, "the rolling agent's sessions are three parts");
  const [read, news, newest] = segments;
  assert.equal(read!.fresh, false, "a part the person has read does not open by itself");
  assert.equal(news!.fresh, true, "unread reports make a part news");
  assert.equal(newest!.live, true, "the running part is live");
  assert.deepEqual([...openByDefault(segments)].sort(), [news!.key, newest!.key].sort(),
    "the newest and any part with news or work open; the read one stays folded");
});

test("the journal lists artifacts newest first, once per ref, filtered by who found it, without cited links", () => {
  const runs = [
    run({
      runId: "older", ago: 40 * MIN,
      artifacts: [
        artifact({ kind: "file", ref: "reports/disk.md", source: "agent", at: now - 30 * MIN }),
        artifact({ kind: "link", ref: "https://example.com/disk", source: "auto", at: now - 25 * MIN }),
      ],
    }),
    run({
      runId: "newer", ago: 20 * MIN,
      artifacts: [
        artifact({ kind: "file", ref: "reports/disk.md", source: "auto", at: now - 11 * MIN }),
        artifact({ kind: "file", ref: "notes/other.md", source: "agent", at: now - 9 * MIN }),
        artifact({ kind: "link", ref: "https://example.com/pr/7", source: "agent", at: now - 8 * MIN }),
      ],
    }),
  ];
  assert.deepEqual(streamArtifacts(runs).map((item) => [item.run.runId, item.artifact.ref]),
    [["newer", "https://example.com/pr/7"], ["newer", "notes/other.md"], ["newer", "reports/disk.md"]],
    "newest first, the run that produced a ref last wins it, and a link Polyth lifted from the words is left out");
  assert.deepEqual(streamArtifacts(runs, "agent").map((item) => [item.run.runId, item.artifact.ref]),
    [["newer", "https://example.com/pr/7"], ["newer", "notes/other.md"], ["older", "reports/disk.md"]], "only what the agent listed, its links included");
  assert.deepEqual(streamArtifacts(runs, "auto").map((item) => [item.run.runId, item.artifact.ref]),
    [["newer", "reports/disk.md"]], "only what Polyth found");
  assert.equal(streamArtifacts(runs)[2]!.at, now - 11 * MIN, "its own time when the artifact has one");
  assert.deepEqual(artifactSources(runs), { agent: 3, auto: 1 }, "each source counted once per ref");
});

test("an artifact is named by its title, else its file name or its URL", () => {
  assert.equal(artifactName(artifact({ kind: "file", ref: "reports/disk.md", source: "agent", title: "  Disk report  " })),
    "Disk report", "the title wins, trimmed");
  assert.equal(artifactName(artifact({ kind: "file", ref: "reports/night/disk.md", source: "auto" })), "disk.md");
  assert.equal(artifactName(artifact({ kind: "link", ref: "https://example.com:8443/docs/page/?q=1", source: "agent" })),
    "example.com:8443/docs/page", "a link reads as its host and path");
  assert.equal(artifactName(artifact({ kind: "link", ref: "https://example.com/", source: "agent" })), "example.com");
  assert.equal(artifactName(artifact({ kind: "link", ref: "not a url", source: "agent" })), "not a url",
    "anything else reads as itself");
});

test("the calendar marks the days that need attention, and the days of quiet checks alone", () => {
  const at = (daysAgo: number, hour: number): number => {
    const date = new Date(now);
    date.setDate(date.getDate() - daysAgo);
    date.setHours(hour, 0, 0, 0);
    return date.getTime();
  };
  const runs = [
    { ...run({ runId: "q1", ago: 0, sessionId: "s-1", signal: "quiet" }), startedAt: at(0, 8), finishedAt: at(0, 8) + MIN },
    { ...run({ runId: "a1", ago: 0, signal: "alert", headline: "Disk full" }), startedAt: at(0, 9), finishedAt: at(0, 9) + MIN },
    { ...run({ runId: "f1", ago: 0, status: "failed" }), startedAt: at(1, 9), finishedAt: at(1, 9) + MIN },
    { ...run({ runId: "u1", ago: 0, signal: "update", headline: "Done" }), startedAt: at(1, 10), finishedAt: at(1, 10) + MIN },
    { ...run({ runId: "q2", ago: 0, signal: "quiet" }), startedAt: at(2, 8), finishedAt: at(2, 8) + MIN },
    { ...run({ runId: "q3", ago: 0, signal: "quiet" }), startedAt: at(2, 9), finishedAt: at(2, 9) + MIN },
  ];
  const days = calendarDays(runs);
  assert.deepEqual([...days.keys()].sort(), [midnightOf(at(2, 8)), midnightOf(at(1, 9)), midnightOf(at(0, 8))]);
  const today = days.get(midnightOf(at(0, 8)))!;
  assert.deepEqual(today.runs.map((item) => item.runId), ["q1", "a1"], "a day holds its runs in time order");
  assert.equal(today.alert, true, "an alert marks the day");
  assert.equal(today.quietOnly, false, "a day with a report is not only quiet checks");
  const yesterday = days.get(midnightOf(at(1, 9)))!;
  assert.equal(yesterday.alert, true, "a failed run marks the day too");
  assert.equal(yesterday.quietOnly, false);
  const quiet = days.get(midnightOf(at(2, 8)))!;
  assert.equal(quiet.alert, false, "checks alone ask for nothing");
  assert.equal(quiet.quietOnly, true, "and read as a quiet day");
  assert.equal(quiet.runs.length, 2);
});
