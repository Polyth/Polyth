// The agent's page as one stream: its conversations and the spans of lone
// wakes between them, what folds open, the journal of artifacts it produced
// and the days the calendar marks. DOM-free, so the parts are tested directly.
import test from "node:test";
import assert from "node:assert/strict";
import type { AgentRunArtifactDto, ScheduleRunDto } from "@polyth/session/web-api";
import { artifactName, artifactSources, streamArtifacts } from "../widgets/agentStream.ts";

const MIN = 60_000;
const now = Date.now();
const run = (over: Partial<ScheduleRunDto> & { runId: string; ago: number }): ScheduleRunDto => {
  const { ago, ...rest } = over;
  return { startedAt: now - ago, finishedAt: now - ago + 2 * MIN, status: "ok", trigger: "schedule", ...rest };
};
const artifact = (over: Partial<AgentRunArtifactDto> & Pick<AgentRunArtifactDto, "kind" | "ref" | "source">): AgentRunArtifactDto => over;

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
